import { ArrowTurnBackwardIcon, Cancel01Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";

import { Field, FieldLabel } from "@/shared/components/ui/field";
import { Input } from "@/shared/components/ui/input";
import { cn } from "@/shared/lib/utils";

import { AskFooter, GuideShell } from "../guide-shell";
import { publicUrl } from "../model";
import { GroupRow, Hint, PaneTable, Pill, Said, answerCell, cell, questionCell } from "../parts";
import { useGuide } from "../use-guide";
import { builtWith } from "./service-edit";

const ENGINE_LABEL = { postgres: "PostgreSQL", redis: "Redis" } as const;

function DropToggle({
  dropped,
  name,
  onToggle,
}: {
  dropped: boolean;
  name: string;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-label={dropped ? `Create ${name} after all` : `Don't create ${name}`}
      title={dropped ? "Create it after all" : "Don't create"}
      className="inline-grid size-[26px] place-items-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
    >
      <HugeiconsIcon
        icon={dropped ? ArrowTurnBackwardIcon : Cancel01Icon}
        strokeWidth={1.8}
        className="size-3.5"
      />
    </button>
  );
}

export function ProjectPage() {
  const { state, update, next, derived } = useGuide();
  const services = derived.services;
  const kept = services.filter((s) => !state.dropped.includes(s.id));
  const proposedDbs = (["postgres", "redis"] as const).filter((engine) =>
    derived.envRows.some(
      (r) =>
        r.proposal.kind === "database" &&
        r.proposal.engine === engine &&
        state.decisions[r.id] !== "later" &&
        state.decisions[r.id] !== "fixed",
    ),
  );
  const toggle = (id: string) =>
    update((s) => ({
      ...s,
      dropped: s.dropped.includes(id) ? s.dropped.filter((x) => x !== id) : [...s.dropped, id],
    }));

  return (
    <GuideShell
      ask={
        <>
          <Field>
            {/* The hint sits beside the label, not in it: a button inside a
                label would become part of the input's accessible name. */}
            <span className="flex items-center gap-1">
              <FieldLabel htmlFor="project-name">Project name</FieldLabel>
              <Hint text="Groups these services and databases. The address of each service includes it." />
            </span>
            <Input
              id="project-name"
              value={state.projectName ?? derived.projectName}
              onChange={(e) => update((s) => ({ ...s, projectName: e.target.value }))}
            />
          </Field>
          {kept.length === 0 ? (
            <Said tone="warn">
              Every service is removed. Keep at least one, or go back and pick a repository.
            </Said>
          ) : (
            <Said tone="ok">
              Built from what you confirmed. Remove anything you don't want; all of it stays
              editable after launch.
            </Said>
          )}
        </>
      }
      footer={
        <AskFooter
          primary={{
            label: "Continue to team",
            onClick: next,
            disabled: kept.length === 0 || !(state.projectName ?? derived.projectName).trim(),
          }}
        />
      }
      pane={
        <PaneTable
          title={<span className="font-mono">{derived.projectSlug}</span>}
          sub={
            <>
              <Pill>draft</Pill>
              <span className="ml-2">
                {kept.length} {kept.length === 1 ? "service" : "services"} ·{" "}
                {derived.databases.length}{" "}
                {derived.databases.length === 1 ? "database" : "databases"}
              </span>
            </>
          }
          columns={[
            { label: "Name", className: "w-[24%]" },
            { label: "What", className: "w-[24%]" },
            { label: "Address" },
            { label: "", className: "w-[44px]" },
          ]}
        >
          <GroupRow label="Services" count={kept.length} span={4} />
          {services.map((svc) => {
            const dropped = state.dropped.includes(svc.id);
            return (
              <tr key={svc.id} className={cn(dropped && "opacity-45")}>
                <td className={answerCell}>
                  <span className={cn("font-mono text-[12.5px]", dropped && "line-through")}>
                    {svc.name}
                  </span>
                </td>
                <td className={questionCell}>
                  {builtWith(svc)} · {svc.repo.split("/").at(-1)}
                </td>
                <td className={cn(cell, "truncate font-mono text-[12px]")}>
                  {svc.port === null ? (
                    <span className="font-sans text-muted-foreground">no public port</span>
                  ) : derived.publishSuffix ? (
                    publicUrl(svc.name, derived.projectSlug, derived.publishSuffix).replace(
                      "https://",
                      "",
                    )
                  ) : (
                    "assigned at launch"
                  )}
                </td>
                <td className={cn(cell, "text-right")}>
                  <DropToggle dropped={dropped} name={svc.name} onToggle={() => toggle(svc.id)} />
                </td>
              </tr>
            );
          })}
          {proposedDbs.length > 0 ? (
            <>
              <GroupRow label="Databases" count={derived.databases.length} span={4} />
              {proposedDbs.map((engine) => {
                const dropped = state.dropped.includes(`db:${engine}`);
                return (
                  <tr key={engine} className={cn(dropped && "opacity-45")}>
                    <td className={answerCell}>
                      <span className={cn("font-mono text-[12.5px]", dropped && "line-through")}>
                        {engine}
                      </span>
                    </td>
                    <td className={questionCell}>{ENGINE_LABEL[engine]}</td>
                    <td className={questionCell}>
                      {dropped ? "variables that use it are left out" : "internal only"}
                    </td>
                    <td className={cn(cell, "text-right")}>
                      <DropToggle
                        dropped={dropped}
                        name={engine}
                        onToggle={() => toggle(`db:${engine}`)}
                      />
                    </td>
                  </tr>
                );
              })}
            </>
          ) : null}
        </PaneTable>
      }
    />
  );
}
