/** How an env row's proposal reads, and the box its value is typed into. */
import { useState } from "react";

import { Key01Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";

import { Button } from "@/shared/components/ui/button";
import { Input } from "@/shared/components/ui/input";

import { envDecision, type EnvRow } from "../model";
import { EditBox, Pill } from "../parts";
import { useGuide } from "../use-guide";

const ENGINE_LABEL = { postgres: "PostgreSQL", redis: "Redis" } as const;

/** Secret rows keep their value in this tab only (never in the saved state). */
export const isSecretRow = (row: EnvRow) =>
  row.proposal.kind === "secret" || row.proposal.kind === "generate";

function FixedValue({ row }: { row: EnvRow }) {
  const { state, secrets } = useGuide();
  if (!isSecretRow(row))
    return <span className="font-mono text-[12.5px]">{state.envValues[row.id]}</span>;
  return <span className="font-mono text-[12.5px]">••••••••{secrets[row.id]?.slice(-4)}</span>;
}

export function ProposedValue({ row }: { row: EnvRow }) {
  const { state, secrets } = useGuide();
  const decision = envDecision(state, secrets, row);
  if (decision === "later") {
    return (
      <>
        Left out
        <span className="block text-xs font-normal text-warning">
          Open point · set it on the service later
        </span>
      </>
    );
  }
  if (decision === "fixed") return <FixedValue row={row} />;
  const p = row.proposal;
  switch (p.kind) {
    case "database":
      return (
        <>
          Link to new {ENGINE_LABEL[p.engine]}{" "}
          <span className="font-mono text-[12.5px]">{p.engine}</span>
        </>
      );
    case "generate":
      return <>Generate, 48 characters</>;
    case "public-url":
    case "literal":
      return <span className="font-mono text-[12.5px]">{p.value}</span>;
    case "secret":
      return (
        <Pill tone="warn">
          <HugeiconsIcon icon={Key01Icon} strokeWidth={2} className="size-3" />
          secret, not in the repo
        </Pill>
      );
    case "value":
      return <span className="font-normal text-muted-foreground">No value in the repo</span>;
  }
}

export function EnvEdit({ row, onDone }: { row: EnvRow; onDone: () => void }) {
  const { state, update, setSecret } = useGuide();
  const [draft, setDraft] = useState(isSecretRow(row) ? "" : (state.envValues[row.id] ?? ""));
  const secret = isSecretRow(row);

  const save = () => {
    if (!draft) return;
    if (secret) {
      // Its decision is the value itself, held in this tab (see envDecision).
      setSecret(row.id, draft);
      update((s) => {
        const decisions = { ...s.decisions };
        delete decisions[row.id];
        return { ...s, decisions };
      });
    } else {
      update((s) => ({
        ...s,
        envValues: { ...s.envValues, [row.id]: draft },
        decisions: { ...s.decisions, [row.id]: "fixed" },
      }));
    }
    onDone();
  };
  const leaveOut = () => {
    update((s) => ({ ...s, decisions: { ...s.decisions, [row.id]: "later" } }));
    onDone();
  };

  return (
    <EditBox
      title={<span className="font-mono">{row.key}</span>}
      note={
        secret
          ? "Kept in this tab until launch, then stored encrypted on the service. Never shown in full again."
          : `For ${row.service}. Stored on the service at launch.`
      }
    >
      <Input
        autoFocus
        type={secret ? "password" : "text"}
        className="font-mono"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") save();
        }}
      />
      <div className="flex items-center gap-2">
        <Button variant="ghost" size="sm" onClick={leaveOut}>
          Leave it out for now
        </Button>
        <span className="flex-1" />
        <Button variant="ghost" size="sm" onClick={onDone}>
          Cancel
        </Button>
        <Button size="sm" disabled={!draft} onClick={save}>
          Save
        </Button>
      </div>
    </EditBox>
  );
}
