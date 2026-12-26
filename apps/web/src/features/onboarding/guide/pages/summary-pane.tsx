/** The summary before launch: what is drafted, what is still open and on whom
 *  it waits, and what launch will do. */
import { CheckmarkCircle02Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";

import { cn } from "@/shared/lib/utils";

import { GroupRow, PaneTable, Pill, answerCell, cell, questionCell } from "../parts";
import { useGuide } from "../use-guide";

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function DraftedRows() {
  const { state, derived } = useGuide();
  const kept = derived.services.filter((s) => !state.dropped.includes(s.id));
  const rows: [string, string, string][] = [
    [`Project ${derived.projectSlug}`, "", "draft"],
    [plural(kept.length, "service", "services"), kept.map((s) => s.name).join(", "), "draft"],
    [
      plural(derived.databases.length, "database", "databases"),
      derived.databases.map((d) => d.name).join(", "),
      "draft",
    ],
    [
      plural(derived.envRows.length - derived.laterEnv.length, "variable", "variables"),
      "",
      "provisional",
    ],
  ];
  return (
    <>
      <GroupRow label="Drafted" count={rows.length} span={3} aside="nothing runs yet" />
      {rows.map(([what, who, status]) => (
        <tr key={what}>
          <td className={answerCell}>{what}</td>
          <td className={cn(cell, "truncate font-mono text-xs text-muted-foreground")}>{who}</td>
          <td className={questionCell}>
            <Pill>{status}</Pill>
          </td>
        </tr>
      ))}
    </>
  );
}

function OpenRows() {
  const { derived, dns } = useGuide();
  const domainPending = Boolean(dns?.baseDomain) && dns?.wildcard?.state !== "pointing-here";
  const count = derived.laterEnv.length + (domainPending ? 1 : 0);
  if (count === 0) return null;
  return (
    <>
      <GroupRow label="Still open" count={count} span={3} aside={`${count} waiting`} />
      {derived.laterEnv.map((row) => (
        <tr key={row.id}>
          <td className={answerCell}>
            <span className="font-mono text-[12.5px]">{row.key}</span>
          </td>
          <td className={questionCell}>You</td>
          <td className={questionCell}>
            <span className="flex items-center justify-between gap-2">
              <span className="text-xs">set on {row.service}</span>
              <Pill tone="warn">open</Pill>
            </span>
          </td>
        </tr>
      ))}
      {domainPending ? (
        <tr>
          <td className={answerCell}>
            DNS <span className="font-mono text-[12.5px]">*.{dns?.baseDomain}</span>
          </td>
          <td className={questionCell}>Your DNS provider</td>
          <td className={questionCell}>
            <span className="flex items-center justify-between gap-2">
              <span className="text-xs">rechecked in Settings</span>
              <Pill tone="warn">waits</Pill>
            </span>
          </td>
        </tr>
      ) : null}
    </>
  );
}

export function SummaryPane({ nothingToLaunch }: { nothingToLaunch: boolean }) {
  const { state, derived } = useGuide();
  const kept = derived.services.filter((s) => !state.dropped.includes(s.id));
  const invites = state.invites;
  return (
    <PaneTable
      columns={[
        { label: "Result", className: "w-[40%]" },
        { label: "Who", className: "w-[22%]" },
        { label: "Status" },
      ]}
    >
      {nothingToLaunch ? null : <DraftedRows />}
      <OpenRows />
      <GroupRow
        label="At launch"
        count={(nothingToLaunch ? 0 : 1) + (invites.length > 0 ? 1 : 0)}
        span={3}
      />
      {nothingToLaunch ? null : (
        <tr>
          <td className={answerCell}>
            First deploy of {kept.length + derived.databases.length} resources
          </td>
          <td className={questionCell}>this server</td>
          <td className={questionCell}>databases first, then builds</td>
        </tr>
      )}
      <tr>
        <td className={answerCell}>
          {invites.length > 0
            ? `${plural(invites.length, "invite", "invites")} ${invites.length === 1 ? "goes" : "go"} out`
            : "No invites"}
        </td>
        <td className={questionCell} colSpan={2}>
          {invites.map((i) => i.email).join(", ") || "Just you"}
        </td>
      </tr>
      {nothingToLaunch ? null : (
        <tr>
          <td className={cell} colSpan={3}>
            <span className="flex items-center gap-2 text-muted-foreground">
              <HugeiconsIcon
                icon={CheckmarkCircle02Icon}
                strokeWidth={1.8}
                className="size-4 text-success"
              />
              Everything here stays editable on the project after launch.
            </span>
          </td>
        </tr>
      )}
    </PaneTable>
  );
}
