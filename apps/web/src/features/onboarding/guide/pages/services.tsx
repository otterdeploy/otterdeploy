import { useState } from "react";

import { Tick02Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";

import { Button } from "@/shared/components/ui/button";
import { cn } from "@/shared/lib/utils";

import { AskFooter, GuideShell } from "../guide-shell";
import { isSettled } from "../model";
import {
  DecisionCell,
  PaneTable,
  Said,
  answerCell,
  questionCell,
  sourceCell,
  actionCell,
  actionHead,
} from "../parts";
import { useGuide } from "../use-guide";
import { ServiceEdit, answerOf, questionOf } from "./service-edit";

function ServicesPane({
  editing,
  onEdit,
}: {
  editing: string | null;
  onEdit: (id: string) => void;
}) {
  const { state, update, derived } = useGuide();
  const rows = derived.serviceRows;
  const open = derived.openServices;
  const decide = (id: string, decision: "ok" | undefined) =>
    update((s) => {
      const decisions = { ...s.decisions };
      if (decision) decisions[id] = decision;
      else delete decisions[id];
      return { ...s, decisions };
    });
  const acceptAll = () =>
    update((s) => ({
      ...s,
      decisions: {
        ...s.decisions,
        ...Object.fromEntries(
          rows.filter((r) => !isSettled(s.decisions[r.id])).map((r) => [r.id, "ok" as const]),
        ),
      },
    }));

  return (
    <PaneTable
      title="Services"
      sub={`${rows.length - open} of ${rows.length} accepted`}
      aside={
        open > 0 ? (
          <>
            <span className="text-[12.5px] text-muted-foreground">{open} open</span>
            <Button variant="outline" size="xs" onClick={acceptAll}>
              <HugeiconsIcon icon={Tick02Icon} strokeWidth={2} />
              Accept all
            </Button>
          </>
        ) : null
      }
      columns={[
        { label: "Question", className: "w-[30%]" },
        { label: "Answer" },
        { label: "Source", className: "w-[26%]", mobile: false },
        { label: "", className: actionHead },
      ]}
    >
      {rows.map((row) => (
        <tr key={row.id} className={cn(editing === row.id && "bg-primary/5")}>
          <td className={questionCell}>{questionOf(row, state)}</td>
          <td className={answerCell}>{answerOf(row, state, derived.services)}</td>
          <td className={sourceCell} title={row.source}>
            {state.decisions[row.id] === "fixed" ? "your answer" : row.source}
          </td>
          <td className={actionCell}>
            <DecisionCell
              label={questionOf(row, state)}
              decision={state.decisions[row.id]}
              onAccept={() => decide(row.id, "ok")}
              onReject={() => onEdit(row.id)}
              onUndo={() => decide(row.id, undefined)}
            />
          </td>
        </tr>
      ))}
    </PaneTable>
  );
}

function ServicesSaid({ count, open }: { count: number; open: number }) {
  if (count === 0)
    return (
      <Said tone="warn">
        Nothing deployable was found. Go back and pick another repository, or continue without one.
      </Said>
    );
  if (open > 0)
    return <Said tone="info">Accept each row, or mark it wrong to correct it. {open} open.</Said>;
  return <Said tone="ok">All services confirmed.</Said>;
}

export function ServicesPage() {
  const { next, derived } = useGuide();
  const [editing, setEditing] = useState<string | null>(null);
  const rows = derived.serviceRows;
  const editingRow = rows.find((r) => r.id === editing) ?? null;
  const open = derived.openServices;

  return (
    <GuideShell
      ask={
        editingRow ? (
          <ServiceEdit key={editingRow.id} row={editingRow} onDone={() => setEditing(null)} />
        ) : (
          <ServicesSaid count={rows.length} open={open} />
        )
      }
      footer={
        <AskFooter
          primary={{
            label: "Continue to environment",
            onClick: next,
            disabled: (open > 0 && rows.length > 0) || editing !== null,
          }}
        />
      }
      pane={<ServicesPane editing={editing} onEdit={setEditing} />}
    />
  );
}
