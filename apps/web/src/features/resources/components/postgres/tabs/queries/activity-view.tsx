/**
 * Activity: pg_stat_activity now. One summary line, then the sessions with
 * their state / wait event, how long the statement has run, who blocks whom,
 * and the two controls. Cancel ends a statement; terminate ends the session,
 * so it asks first.
 */
import type { InferRouterOutputs } from "@orpc/server";
import type { AppRouter } from "@otterdeploy/api/routers/index";

import { useState } from "react";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/shared/components/ui/alert-dialog";
import { Button } from "@/shared/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/shared/components/ui/table";
import { cn } from "@/shared/lib/utils";

import { SqlText } from "./bits";
import { formatSecs, shortSql } from "./format";
import { useCancelBackend } from "./use-performance";

type Activity = InferRouterOutputs<AppRouter>["database"]["performance"]["activity"];
type Session = Activity["sessions"][number];

function WaitCell({ s }: { s: Session }) {
  if (s.state === "idle") return <span className="text-muted-foreground">idle</span>;
  if (s.state.startsWith("idle in transaction")) {
    return (
      <span className="text-warning">
        idle in txn
        {s.xactSecs !== null ? (
          <span className="block text-[11px] text-muted-foreground">
            open {formatSecs(s.xactSecs)}
          </span>
        ) : null}
      </span>
    );
  }
  const type = s.waitEventType ?? "CPU";
  return (
    <span className={cn(type === "Lock" && "text-destructive")}>
      {type}
      {s.waitEvent ? <span className="text-muted-foreground">/{s.waitEvent}</span> : null}
      {s.blockedBy.length > 0 ? (
        <span className="block text-[11px] text-destructive">
          blocked by {s.blockedBy.join(", ")}
        </span>
      ) : null}
    </span>
  );
}

export function ActivityView({ resourceId, data }: { resourceId: string; data: Activity }) {
  const cancel = useCancelBackend();
  const [terminating, setTerminating] = useState<Session | null>(null);
  const sessions = [...data.sessions].sort((a, b) => (b.querySecs ?? -1) - (a.querySecs ?? -1));
  const active = sessions.filter((s) => s.state === "active").length;
  const blocked = sessions.filter((s) => s.blockedBy.length > 0).length;
  const idleTxn = sessions.filter((s) => s.state.startsWith("idle in transaction")).length;
  const oldest = Math.max(0, ...sessions.map((s) => s.xactSecs ?? 0));

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap gap-x-5 gap-y-1 text-[12.5px] text-muted-foreground">
        <span>
          <b className="font-mono font-medium text-foreground">{active}</b> active
        </span>
        <span>
          <b
            className={cn(
              "font-mono font-medium",
              blocked > 0 ? "text-destructive" : "text-foreground",
            )}
          >
            {blocked}
          </b>{" "}
          waiting on a lock
        </span>
        <span>
          <b
            className={cn(
              "font-mono font-medium",
              idleTxn > 0 ? "text-warning" : "text-foreground",
            )}
          >
            {idleTxn}
          </b>{" "}
          idle in transaction
        </span>
        <span>
          oldest transaction{" "}
          <b className="font-mono font-medium text-foreground">
            {oldest > 0 ? formatSecs(oldest) : "–"}
          </b>
        </span>
        <span className="flex-1" />
        <span>refreshes every 3 s</span>
      </div>

      <div className="overflow-hidden rounded-lg bg-card ring-1 ring-foreground/10">
        <Table className="table-fixed [&_td:first-child]:pl-4 [&_td:last-child]:pr-4 [&_th:first-child]:pl-4 [&_th:last-child]:pr-4">
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead className="w-14 text-right">pid</TableHead>
              <TableHead className="w-36">application</TableHead>
              <TableHead className="w-40">state / wait</TableHead>
              <TableHead className="w-20 text-right">running</TableHead>
              <TableHead>statement</TableHead>
              <TableHead className="w-36" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {sessions.map((s) => (
              <TableRow
                key={s.pid}
                className={cn("hover:bg-transparent", s.blockedBy.length > 0 && "bg-destructive/5")}
              >
                <TableCell className="py-2 text-right font-mono text-[12px] text-muted-foreground tabular-nums">
                  {s.pid}
                </TableCell>
                <TableCell
                  className="truncate py-2 font-mono text-[11.5px]"
                  title={s.applicationName || s.user}
                >
                  {s.applicationName || <span className="text-muted-foreground">{s.user}</span>}
                </TableCell>
                <TableCell className="py-2 text-[12px]">
                  <WaitCell s={s} />
                </TableCell>
                <TableCell
                  className={cn(
                    "py-2 text-right font-mono text-[12px] tabular-nums",
                    s.state !== "active" && "text-muted-foreground",
                  )}
                >
                  {s.state === "active" ? formatSecs(s.querySecs) : "–"}
                </TableCell>
                <TableCell className="py-2">
                  <SqlText sql={shortSql(s.query, 110)} className="text-[11.5px]" />
                </TableCell>
                <TableCell className="py-2 text-right">
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={cancel.isPending || s.state !== "active"}
                    onClick={() => cancel.mutate({ resourceId, pid: s.pid, terminate: false })}
                  >
                    Cancel
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={cancel.isPending}
                    onClick={() => setTerminating(s)}
                  >
                    Terminate
                  </Button>
                </TableCell>
              </TableRow>
            ))}
            {sessions.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={6} className="py-8 text-center text-xs text-muted-foreground">
                  No client sessions besides this one.
                </TableCell>
              </TableRow>
            ) : null}
          </TableBody>
        </Table>
      </div>

      <TerminateDialog
        session={terminating}
        onClose={() => setTerminating(null)}
        onConfirm={(pid) => {
          cancel.mutate({ resourceId, pid, terminate: true });
          setTerminating(null);
        }}
      />
    </div>
  );
}

function TerminateDialog({
  session,
  onClose,
  onConfirm,
}: {
  session: Session | null;
  onClose: () => void;
  onConfirm: (pid: number) => void;
}) {
  return (
    <AlertDialog
      open={session !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Terminate session {session?.pid}?</AlertDialogTitle>
          <AlertDialogDescription>
            {session?.applicationName || session?.user} loses its connection and any open
            transaction rolls back. Cancel only ends the running statement; terminate ends the
            session.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel
            render={
              <Button variant="outline" size="sm">
                Keep it
              </Button>
            }
          />
          <AlertDialogAction
            render={
              <Button
                variant="destructive"
                size="sm"
                onClick={() => {
                  if (session) onConfirm(session.pid);
                }}
              >
                Terminate
              </Button>
            }
          />
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
