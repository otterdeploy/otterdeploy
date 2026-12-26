/** What launch did: the project, the setup now running in the background, and
 *  a copyable link for every invite (email may not be set up on this server). */
import { useState } from "react";

import { Copy01Icon, Tick02Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";

import { acceptInviteUrl } from "@/features/team/data/use-team";
import { authClient } from "@/lib/auth-client";
import { Button } from "@/shared/components/ui/button";

import type { LaunchOutcome } from "../use-guide";

import { GroupRow, PaneTable, Pill, answerCell, questionCell } from "../parts";

function CopyLink({ link }: { link: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      variant="outline"
      size="xs"
      onClick={async () => {
        await navigator.clipboard.writeText(link);
        setCopied(true);
        setTimeout(() => setCopied(false), 1200);
      }}
    >
      <HugeiconsIcon icon={copied ? Tick02Icon : Copy01Icon} strokeWidth={1.8} />
      {copied ? "Copied" : "Copy link"}
    </Button>
  );
}

export async function sendInvites(
  organizationId: string,
  invites: { email: string; role: "admin" | "member" }[],
): Promise<LaunchOutcome["invites"]> {
  return Promise.all(
    invites.map(async (invite) => {
      const res = await authClient.organization.inviteMember({
        email: invite.email,
        role: invite.role,
        organizationId,
      });
      if (res.error || !res.data) {
        return { email: invite.email, link: "", failed: res.error?.message ?? "Could not invite" };
      }
      return { email: invite.email, link: acceptInviteUrl(res.data.id), failed: null };
    }),
  );
}

function InviteRows({ invites }: { invites: LaunchOutcome["invites"] }) {
  if (invites.length === 0) return null;
  return (
    <>
      <GroupRow label="Invites" count={invites.length} span={2} />
      {invites.map((invite) => (
        <tr key={invite.email}>
          <td className={answerCell}>
            <span className="font-mono text-[12.5px]">{invite.email}</span>
            {invite.failed ? (
              <span className="block text-xs font-normal text-warning">{invite.failed}</span>
            ) : null}
          </td>
          <td className={questionCell}>
            {invite.link ? <CopyLink link={invite.link} /> : <Pill tone="warn">failed</Pill>}
          </td>
        </tr>
      ))}
    </>
  );
}

export function LaunchedPane({ outcome }: { outcome: LaunchOutcome }) {
  if (outcome.projectSlug === "") {
    return (
      <PaneTable
        title="Workspace"
        sub="ready"
        columns={[{ label: "Result" }, { label: "Status", className: "w-[34%]" }]}
      >
        <InviteRows invites={outcome.invites} />
      </PaneTable>
    );
  }
  return (
    <PaneTable
      title={<span className="font-mono">{outcome.projectSlug}</span>}
      sub="launched"
      columns={[{ label: "Result" }, { label: "Status", className: "w-[34%]" }]}
    >
      <tr>
        <td className={answerCell}>Project created</td>
        <td className={questionCell}>
          <Pill tone="ok">done</Pill>
        </td>
      </tr>
      <tr>
        <td className={answerCell}>Databases and services, then the first builds</td>
        <td className={questionCell}>
          <Pill busy>setting up</Pill>
        </td>
      </tr>
      <InviteRows invites={outcome.invites} />
    </PaneTable>
  );
}
