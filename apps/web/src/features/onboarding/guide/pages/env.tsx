import { useState } from "react";

import { Alert02Icon, Tick02Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";

import { Button } from "@/shared/components/ui/button";
import { cn } from "@/shared/lib/utils";

import { AskFooter, GuideShell } from "../guide-shell";
import { envDecision, needsValue, type EnvRow } from "../model";
import {
  DecisionCell,
  PaneTable,
  Said,
  answerCell,
  cell,
  questionCell,
  sourceCell,
  actionCell,
  actionHead,
} from "../parts";
import { useGuide } from "../use-guide";
import { EnvEdit, ProposedValue } from "./env-edit";

function CommittedEnvRows() {
  const { state } = useGuide();
  const repos = state.repoIds.flatMap((id) => {
    const f = state.findings[id];
    return f && !f.error && f.committedEnv ? [f] : [];
  });
  return repos.map((f) => (
    <tr key={f.id}>
      <td className={questionCell}>
        <span className="font-mono text-xs text-warning">{f.committedEnv}</span>
      </td>
      <td className={answerCell}>
        Committed in <span className="font-mono text-[12.5px]">{f.fullName}</span>
        <span className="block text-xs font-normal text-warning">
          Secrets are in the git history. Rotate them; we don't read the file.
        </span>
      </td>
      <td className={sourceCell}>{f.committedEnv}</td>
      <td className={cn(cell, "text-right text-warning")}>
        <HugeiconsIcon icon={Alert02Icon} strokeWidth={1.8} className="ml-auto size-4" />
      </td>
    </tr>
  ));
}

function EnvAside({ acceptable }: { acceptable: readonly EnvRow[] }) {
  const { update, derived } = useGuide();
  const open = derived.openEnv;
  if (open === 0) return null;
  return (
    <>
      <span className="text-[12.5px] text-muted-foreground">{open} open</span>
      {acceptable.length > 0 ? (
        <Button
          variant="outline"
          size="xs"
          onClick={() =>
            update((s) => ({
              ...s,
              decisions: {
                ...s.decisions,
                ...Object.fromEntries(acceptable.map((r) => [r.id, "ok" as const])),
              },
            }))
          }
        >
          <HugeiconsIcon icon={Tick02Icon} strokeWidth={2} />
          Accept all
        </Button>
      ) : null}
    </>
  );
}

function EnvPane({ editing, onEdit }: { editing: string | null; onEdit: (id: string) => void }) {
  const { state, update, derived, setSecret, secrets } = useGuide();
  const rows = derived.envRows;
  const decisionOf = (row: EnvRow) => envDecision(state, secrets, row);
  const multiService = new Set(rows.map((r) => r.serviceId)).size > 1;
  const acceptable = rows.filter((r) => !needsValue(r) && decisionOf(r) === undefined);
  const setDecision = (id: string, decision: "ok" | undefined) =>
    update((s) => {
      const decisions = { ...s.decisions };
      const envValues = { ...s.envValues };
      if (decision) decisions[id] = decision;
      else {
        delete decisions[id];
        delete envValues[id];
      }
      return { ...s, decisions, envValues };
    });

  return (
    <PaneTable
      title="Environment"
      sub={`${rows.length - derived.openEnv - derived.laterEnv.length} of ${rows.length} accepted`}
      aside={<EnvAside acceptable={acceptable} />}
      columns={[
        { label: "Variable", className: "w-[30%]" },
        { label: "Proposed value" },
        { label: "Source", className: "w-[21%]", mobile: false },
        { label: "", className: actionHead },
      ]}
    >
      {rows.map((row) => (
        <tr key={row.id} className={cn(editing === row.id && "bg-primary/5")}>
          <td className={questionCell}>
            <span className="block truncate font-mono text-xs text-foreground">{row.key}</span>
            {multiService ? <span className="text-xs">{row.service}</span> : null}
          </td>
          <td className={answerCell}>
            <ProposedValue row={row} />
          </td>
          <td className={sourceCell} title={row.source}>
            {decisionOf(row) === "fixed" ? "your answer" : row.source}
          </td>
          <td className={actionCell}>
            {needsValue(row) && decisionOf(row) === undefined ? (
              <Button variant="outline" size="xs" onClick={() => onEdit(row.id)}>
                Set
              </Button>
            ) : (
              <DecisionCell
                label={row.key}
                decision={decisionOf(row)}
                onAccept={() => setDecision(row.id, "ok")}
                onReject={() => onEdit(row.id)}
                onUndo={() => {
                  setSecret(row.id, null);
                  setDecision(row.id, undefined);
                }}
              />
            )}
          </td>
        </tr>
      ))}
      <CommittedEnvRows />
    </PaneTable>
  );
}

function EnvSaid() {
  const { derived } = useGuide();
  const later = derived.laterEnv;
  if (derived.envRows.length === 0)
    return (
      <Said tone="info">
        No .env.example was found, so there is nothing to propose. Add variables on each service
        later.
      </Said>
    );
  if (derived.openEnv > 0)
    return (
      <Said tone="info">
        {derived.openEnv} open. Values we can't read are yours to set, now or later.
      </Said>
    );
  if (later.length > 0) {
    const which = later.length === 1 ? `${later[0]?.key} is` : `${later.length} variables are`;
    return (
      <Said tone="warn">{which} left out as open points. The rest launches without them.</Said>
    );
  }
  return <Said tone="ok">All variables confirmed.</Said>;
}

export function EnvPage() {
  const { next, derived } = useGuide();
  const [editing, setEditing] = useState<string | null>(null);
  const editingRow = derived.envRows.find((r) => r.id === editing) ?? null;

  return (
    <GuideShell
      ask={
        editingRow ? (
          <EnvEdit key={editingRow.id} row={editingRow} onDone={() => setEditing(null)} />
        ) : (
          <EnvSaid />
        )
      }
      footer={
        <AskFooter
          primary={{
            label: "Continue to the project",
            onClick: next,
            disabled: derived.openEnv > 0 || editing !== null,
          }}
        />
      }
      pane={<EnvPane editing={editing} onEdit={setEditing} />}
    />
  );
}
