import { Button } from "@/shared/components/ui/button";

import type { RepoFinding } from "../model";
import type { RepoReadStatus } from "../read";

import { AskFooter, GuideShell } from "../guide-shell";
import { GroupRow, PaneTable, Pill, Said, answerCell, questionCell } from "../parts";
import { useGuide, type DnsView, type ServerRow } from "../use-guide";

const statusCell = `${questionCell} text-right`;

/** A repo's status: the live read when one is running, else what is stored. */
function repoState(
  live: RepoReadStatus | undefined,
  finding: RepoFinding | undefined,
  done: boolean,
): RepoReadStatus {
  if (live) return live;
  if (!done || !finding) return "waiting";
  return finding.error ? "failed" : "read";
}

function RepoPill({ status }: { status: RepoReadStatus }) {
  if (status === "reading") return <Pill busy>reads</Pill>;
  if (status === "failed") return <Pill tone="warn">failed</Pill>;
  if (status === "read") return <Pill tone="ok">read</Pill>;
  return <Pill>waits</Pill>;
}

function whatWasRead(finding: RepoFinding | undefined, done: boolean): string {
  if (finding?.error) return finding.error;
  if (!finding || !done) return "Layout, Dockerfiles, package.json, .env.example";
  const apps = `${finding.apps.length} ${finding.apps.length === 1 ? "app" : "apps"}`;
  const layout = finding.monorepo ? ` · ${finding.monorepo}` : "";
  const env = finding.apps.some((a) => a.envKeys.length > 0) ? " · .env.example" : "";
  return apps + layout + env;
}

function serverSummary(server: ServerRow | undefined): string {
  if (!server) return "Capacity and runtime";
  const docker = server.daemonVersion ? ` · Docker ${server.daemonVersion}` : "";
  return `${server.cpuTotal} vCPU · ${server.memTotalGb} GB${docker}`;
}

function DnsRows({ dns }: { dns: DnsView | null }) {
  if (!dns?.baseDomain) return null;
  return (
    <>
      <GroupRow label="DNS" count={1} span={3} />
      <tr>
        <td className={answerCell}>
          <span className="font-mono text-[12.5px]">*.{dns.baseDomain}</span>
        </td>
        <td className={questionCell}>Wildcard A record</td>
        <td className={statusCell}>
          {dns.wildcard?.state === "pointing-here" ? (
            <Pill tone="ok">found</Pill>
          ) : (
            <Pill tone="warn">not yet</Pill>
          )}
        </td>
      </tr>
    </>
  );
}

function ReadingPane() {
  const { state, reading, readStatus, servers, dns } = useGuide();
  const done = state.readAt !== null && !reading;
  const server = servers[0];
  const statuses = state.repoIds.map((id) => repoState(readStatus[id], state.findings[id], done));
  const extra = dns?.baseDomain ? 1 : 0;
  const readCount = statuses.filter((s) => s === "read").length + (server ? 1 : 0) + extra;
  return (
    <PaneTable
      title="Sources"
      sub={`${readCount} of ${state.repoIds.length + 1 + extra} read`}
      columns={[
        { label: "Source", className: "w-[36%]" },
        { label: "What" },
        { label: "Status", className: "w-[18%] text-right" },
      ]}
    >
      <GroupRow label="This server" count={1} span={3} />
      <tr>
        <td className={answerCell}>
          <span className="font-mono text-[12.5px]">{server?.name ?? "this server"}</span>
        </td>
        <td className={questionCell}>{serverSummary(server)}</td>
        <td className={statusCell}>
          {server ? <Pill tone="ok">read</Pill> : <Pill busy>reads</Pill>}
        </td>
      </tr>
      <GroupRow label="GitHub" count={state.repoIds.length} span={3} />
      {state.repoIds.map((id, i) => (
        <tr key={id}>
          <td className={answerCell}>
            <span className="truncate font-mono text-[12.5px]">
              {state.findings[id]?.fullName ?? id}
            </span>
          </td>
          <td className={questionCell}>{whatWasRead(state.findings[id], done)}</td>
          <td className={statusCell}>
            <RepoPill status={statuses[i] ?? "waiting"} />
          </td>
        </tr>
      ))}
      <DnsRows dns={dns} />
    </PaneTable>
  );
}

function ReadingSaid({ done, failed }: { done: boolean; failed: number }) {
  const { reading } = useGuide();
  if (reading)
    return (
      <Said tone="busy">Usually under a minute. Leave this tab open; it continues from here.</Said>
    );
  if (!done) return <Said tone="info">Reading stopped when the page was left.</Said>;
  if (failed > 0) {
    const which = failed === 1 ? "One repository" : `${failed} repositories`;
    return (
      <Said tone="warn">
        {which} could not be read. You can continue with the rest or read again.
      </Said>
    );
  }
  return <Said tone="ok">Done. Next you check what we found, one group at a time.</Said>;
}

export function ReadingPage() {
  const { state, reading, startReading, next } = useGuide();
  const done = state.readAt !== null && !reading;
  const failed = state.repoIds.filter((id) => state.findings[id]?.error).length;
  const canRetry = !reading && (!done || failed > 0);

  return (
    <GuideShell
      ask={
        <>
          <ReadingSaid done={done} failed={failed} />
          {canRetry ? (
            <Button variant="outline" className="self-start" onClick={() => void startReading()}>
              {done ? "Read again" : "Start reading"}
            </Button>
          ) : null}
        </>
      }
      footer={
        <AskFooter
          showBack={false}
          waiting={reading ? "Continue once read" : undefined}
          primary={{ label: "Check what we found", onClick: next, disabled: !done }}
        />
      }
      pane={<ReadingPane />}
    />
  );
}
