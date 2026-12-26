/**
 * Queries tab: what a managed Postgres is spending its time on.
 *
 * Four tiles, then one of four views — Overview (where the time goes),
 * Statements (pg_stat_statements, one line each), Activity (pg_stat_activity
 * now), Health (the rules' findings). Every number is a live read through the
 * caller's workbench session; "since <reset>" is printed because the counters
 * are cumulative and nothing here has a time axis yet.
 *
 * Before pg_stat_statements is enabled, Overview and Statements are dark and
 * the enable card says what enabling costs; Activity and Health work anyway.
 */
import type { InferRouterOutputs } from "@orpc/server";
import type { AppRouter } from "@otterdeploy/api/routers/index";

import { useState } from "react";

import { toast } from "sonner";

import { useNowTick } from "@/features/resources/components/_shared/overview-atoms";
import { Button } from "@/shared/components/ui/button";
import { copyToClipboard } from "@/shared/lib/clipboard";

import type { PostgresBodyProps } from "../../types";
import type { QueriesView } from "./bits";

import { errMessage } from "../data/use-data-studio-sql";
import { ActivityView } from "./activity-view";
import { ViewSwitch } from "./bits";
import { EnableCard } from "./enable-card";
import { agoMs, formatClock } from "./format";
import { HealthView } from "./health-view";
import { OverviewView } from "./overview-view";
import { StatementsView } from "./statements-view";
import { ErrorState, LoadingState, QueryState, SessionState } from "./states";
import { Tiles } from "./tiles";
import {
  usePerformanceActivity,
  usePerformanceHealth,
  usePerformanceOverview,
  usePerformanceSession,
  usePerformanceStatements,
  usePerformanceStatus,
  useResetStatements,
} from "./use-performance";

type Status = InferRouterOutputs<AppRouter>["database"]["performance"]["status"];

interface QueriesTabProps {
  resource: PostgresBodyProps["resource"];
  onGoTab: (tab: string) => void;
}

/** The gates: a session, then the status probe. Then the tab proper. */
export function QueriesTab({ resource, onGoTab }: QueriesTabProps) {
  const resourceId = String(resource.resourceId);
  const session = usePerformanceSession(resourceId);
  const connected = session.phase === "connected";
  const status = usePerformanceStatus(resourceId, connected);

  if (!connected) {
    return (
      <SessionState
        phase={session.phase === "error" ? "error" : "connecting"}
        reason={session.reason}
        retry={session.retry}
        name={resource.name}
      />
    );
  }
  if (status.isPending) return <LoadingState />;
  if (status.isError) return <ErrorState message={errMessage(status.error)} />;
  return <QueriesBody resourceId={resourceId} status={status.data} onGoTab={onGoTab} />;
}

function QueriesBody({
  resourceId,
  status,
  onGoTab,
}: {
  resourceId: string;
  status: Status;
  onGoTab: (tab: string) => void;
}) {
  const { enabled } = status;
  const [view, setView] = useState<QueriesView>("overview");
  const [focusId, setFocusId] = useState<string | null>(null);
  // Overview and Statements need the extension; fall through to Activity.
  const shown: QueriesView =
    enabled || view === "activity" || view === "health" ? view : "activity";

  const overview = usePerformanceOverview(resourceId, enabled);
  const statements = usePerformanceStatements(resourceId, enabled && shown === "statements");
  const activity = usePerformanceActivity(resourceId, shown === "activity");
  const health = usePerformanceHealth(resourceId, true);
  const now = useNowTick();

  const openStatement = (queryId: string) => {
    setFocusId(queryId);
    setView("statements");
  };
  const openInEditor = (sql: string) => {
    void copyToClipboard(sql);
    toast.success("Statement copied", {
      description: "Paste it into the SQL editor in the Data tab.",
    });
    onGoTab("data");
  };
  const summary = health.data?.summary;
  const activeNow = activity.data
    ? activity.data.sessions.filter((s) => s.state === "active").length
    : null;

  return (
    <div className="flex flex-col gap-5">
      <Header
        resourceId={resourceId}
        statsResetMs={enabled ? status.statsResetMs : null}
        nowMs={now}
      />
      {enabled ? null : <EnableCard resourceId={resourceId} status={status} />}
      <Tiles overview={overview.data} activeNow={activeNow} summary={summary} />
      <ViewSwitch
        value={shown}
        onChange={setView}
        marks={{
          activity: (overview.data?.sessions.blocked ?? 0) > 0,
          health: (summary?.critical ?? 0) > 0,
        }}
        disabled={{ overview: !enabled, statements: !enabled }}
      />
      <ViewBody
        shown={shown}
        resourceId={resourceId}
        focusId={focusId}
        queries={{ overview, statements, activity, health }}
        onOpenStatement={openStatement}
        onOpenInEditor={openInEditor}
      />
    </div>
  );
}

function ViewBody({
  shown,
  resourceId,
  focusId,
  queries,
  onOpenStatement,
  onOpenInEditor,
}: {
  shown: QueriesView;
  resourceId: string;
  focusId: string | null;
  queries: {
    overview: ReturnType<typeof usePerformanceOverview>;
    statements: ReturnType<typeof usePerformanceStatements>;
    activity: ReturnType<typeof usePerformanceActivity>;
    health: ReturnType<typeof usePerformanceHealth>;
  };
  onOpenStatement: (queryId: string) => void;
  onOpenInEditor: (sql: string) => void;
}) {
  const { overview, statements, activity, health } = queries;
  const openStatement = onOpenStatement;
  const openInEditor = onOpenInEditor;
  return (
    <>
      {shown === "overview" ? (
        <QueryState {...overview} errorText={errMessage}>
          {(data) => <OverviewView data={data} onOpenStatement={openStatement} />}
        </QueryState>
      ) : null}
      {shown === "statements" ? (
        <QueryState {...statements} errorText={errMessage}>
          {(data) => (
            <StatementsView
              statements={data.statements}
              focusId={focusId}
              onOpenInEditor={(s) => openInEditor(s.query)}
            />
          )}
        </QueryState>
      ) : null}
      {shown === "activity" ? (
        <QueryState {...activity} errorText={errMessage}>
          {(data) => <ActivityView resourceId={resourceId} data={data} />}
        </QueryState>
      ) : null}
      {shown === "health" ? (
        <QueryState {...health} errorText={errMessage}>
          {(data) => <HealthView data={data} onOpenStatement={openStatement} />}
        </QueryState>
      ) : null}
    </>
  );
}

function Header({
  resourceId,
  statsResetMs,
  nowMs,
}: {
  resourceId: string;
  statsResetMs: number | null;
  nowMs: number;
}) {
  const reset = useResetStatements();
  return (
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="flex flex-col gap-0.5">
        <h2 className="text-sm font-semibold">Queries</h2>
        <p className="text-xs text-muted-foreground">
          What this database spends its time on: statements, sessions, and the catalog’s health.
        </p>
      </div>
      {statsResetMs !== null ? (
        <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
          <span className="font-mono">
            since {formatClock(statsResetMs)} · {agoMs(statsResetMs, nowMs)}
          </span>
          <Button
            size="xs"
            variant="ghost"
            disabled={reset.isPending}
            onClick={() => reset.mutate({ resourceId })}
            title="pg_stat_statements_reset()"
          >
            Reset
          </Button>
        </div>
      ) : null}
    </div>
  );
}
