/** How a services row reads (question and answer), and its correction form. */
import { useState, type ReactNode } from "react";

import { FRAMEWORK_KINDS } from "@otterdeploy/shared/framework";

import { frameworkLabel } from "@/features/projects/components/framework-logo";
import { Button } from "@/shared/components/ui/button";
import { Field, FieldLabel } from "@/shared/components/ui/field";
import { Input } from "@/shared/components/ui/input";

import { resourceName, type GuideState, type ProposedService, type ServiceRow } from "../model";
import { EditBox } from "../parts";
import { useGuide } from "../use-guide";

const MONOREPO_LABEL: Record<string, string> = {
  turbo: "Turborepo",
  nx: "Nx",
  "pnpm-workspace": "pnpm workspace",
  "yarn-workspace": "Yarn workspace",
  lerna: "Lerna",
};

/** The stored framework as a known kind, or null for an unknown string. */
export const asFramework = (framework: string | null) =>
  FRAMEWORK_KINDS.find((kind) => kind === framework) ?? null;

const repoShort = (state: GuideState, repoId: string) => {
  const full = state.findings[repoId]?.fullName ?? "";
  return full.split("/")[1] ?? full;
};

export function questionOf(row: ServiceRow, state: GuideState): string {
  if (row.kind === "layout") return `How is ${repoShort(state, row.repoId)} laid out?`;
  if (row.kind === "branch") return `Which branch deploys ${repoShort(state, row.repoId)}?`;
  return `What is ${row.service?.path || state.findings[row.repoId]?.fullName}?`;
}

/** How the guide names what builds a service: Dockerfile, a framework's
 *  display name, or the automatic builder. */
export function builtWith(svc: Pick<ProposedService, "builder" | "framework">): string {
  const framework = asFramework(svc.framework);
  if (svc.builder === "dockerfile") return "Dockerfile";
  return framework ? frameworkLabel(framework) : "Built automatically";
}

function appAnswer(svc: ProposedService): ReactNode {
  const what = builtWith(svc);
  return (
    <>
      <span className="mr-1.5 font-mono text-[12px] text-muted-foreground">{svc.name}</span>
      {what}
      {svc.port === null ? ", no public port" : `, port ${svc.port}`}
    </>
  );
}

export function answerOf(
  row: ServiceRow,
  state: GuideState,
  services: readonly ProposedService[],
): ReactNode {
  const repoServices = services.filter((s) => s.repoId === row.repoId);
  if (row.kind === "layout") {
    const n = repoServices.length;
    const tool = MONOREPO_LABEL[state.findings[row.repoId]?.monorepo ?? ""] ?? "Workspace";
    return `${tool}, ${n} ${n === 1 ? "app" : "apps"}`;
  }
  if (row.kind === "branch") return repoServices[0]?.branch ?? "default branch";
  return row.service ? appAnswer(row.service) : null;
}

interface Draft {
  name: string;
  port: string;
  branch: string;
}

const parsePort = (raw: string): number | null => (raw.trim() === "" ? null : Number(raw));
const isPort = (port: number | null) =>
  port === null || (Number.isInteger(port) && port > 0 && port < 65536);

function draftIsValid(row: ServiceRow, draft: Draft): boolean {
  if (row.kind === "app") return isPort(parsePort(draft.port)) && draft.name.trim() !== "";
  if (row.kind === "branch") return draft.branch.trim() !== "";
  return true;
}

function AppFields({ draft, onChange }: { draft: Draft; onChange: (d: Draft) => void }) {
  return (
    <div className="grid grid-cols-[1fr_96px] gap-2">
      <Field>
        <FieldLabel htmlFor="fix-name">Service name</FieldLabel>
        <Input
          id="fix-name"
          autoFocus
          value={draft.name}
          onChange={(e) => onChange({ ...draft, name: e.target.value })}
        />
      </Field>
      <Field>
        <FieldLabel htmlFor="fix-port">Port</FieldLabel>
        <Input
          id="fix-port"
          inputMode="numeric"
          placeholder="none"
          aria-invalid={!isPort(parsePort(draft.port))}
          value={draft.port}
          onChange={(e) => onChange({ ...draft, port: e.target.value.replace(/[^0-9]/g, "") })}
        />
      </Field>
    </div>
  );
}

function BranchField({ draft, onChange }: { draft: Draft; onChange: (d: Draft) => void }) {
  return (
    <Field>
      <FieldLabel htmlFor="fix-branch">Branch</FieldLabel>
      <Input
        id="fix-branch"
        autoFocus
        className="font-mono"
        value={draft.branch}
        onChange={(e) => onChange({ ...draft, branch: e.target.value })}
      />
    </Field>
  );
}

function initialDraft(row: ServiceRow, services: readonly ProposedService[]): Draft {
  const port = row.service?.port;
  return {
    name: row.service?.name ?? "",
    port: port === null || port === undefined ? "" : String(port),
    branch: services.find((s) => s.repoId === row.repoId)?.branch ?? "",
  };
}

export function ServiceEdit({ row, onDone }: { row: ServiceRow; onDone: () => void }) {
  const { state, update, derived } = useGuide();
  const [draft, setDraft] = useState<Draft>(() => initialDraft(row, derived.services));

  const save = () => {
    update((s) => {
      const fixes = { ...s.fixes };
      if (row.kind === "app") {
        fixes[row.id] = { name: resourceName(draft.name), port: parsePort(draft.port) };
      }
      if (row.kind === "branch") fixes[`${row.repoId}:branch`] = { branch: draft.branch.trim() };
      return { ...s, fixes, decisions: { ...s.decisions, [row.id]: "fixed" } };
    });
    onDone();
  };

  return (
    <EditBox
      title={questionOf(row, state)}
      note={
        row.kind === "layout"
          ? "Remove the apps you don't want on the Project page; each app becomes its own service."
          : `We read this from ${row.source}.`
      }
    >
      {row.kind === "app" ? <AppFields draft={draft} onChange={setDraft} /> : null}
      {row.kind === "branch" ? <BranchField draft={draft} onChange={setDraft} /> : null}
      <div className="flex justify-end gap-2">
        <Button variant="ghost" size="sm" onClick={onDone}>
          Cancel
        </Button>
        <Button size="sm" disabled={!draftIsValid(row, draft)} onClick={save}>
          {row.kind === "layout" ? "Understood" : "Save answer"}
        </Button>
      </div>
    </EditBox>
  );
}
