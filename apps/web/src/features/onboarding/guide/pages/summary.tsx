import { Rocket01Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { ID_PREFIX, zSlug } from "@otterdeploy/shared/id";
import { useMutation } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";

import { Alert, AlertDescription } from "@/shared/components/ui/alert";
import { orpc } from "@/shared/server/orpc";

import { AskFooter, GuideShell } from "../guide-shell";
import { buildLaunchPlan } from "../model";
import { Said } from "../parts";
import { useGuide, type GuideOrg, type LaunchOutcome } from "../use-guide";
import { LaunchedPane, sendInvites } from "./launched";
import { SummaryPane } from "./summary-pane";

function LaunchedView({ org, outcome }: { org: GuideOrg; outcome: LaunchOutcome }) {
  const navigate = useNavigate();
  const toProject = outcome.projectSlug !== "";
  const open = () => {
    // The slug launch just returned, validated by the same schema server-side.
    const slug = zSlug(ID_PREFIX.project).safeParse(outcome.projectSlug);
    void (slug.success
      ? navigate({
          to: "/$orgSlug/projects/$projectSlug",
          params: { orgSlug: org.slug, projectSlug: slug.data },
        })
      : navigate({ to: "/$orgSlug", params: { orgSlug: org.slug } }));
  };
  return (
    <GuideShell
      eyebrow="Launch"
      title={toProject ? `Launching ${outcome.projectSlug}` : "Your workspace is ready"}
      ask={
        <Said tone="ok">
          {toProject
            ? "The project is created. Its databases and services are being set up now, then the first builds start; follow them on the project."
            : "Invites are out. Add a project whenever you're ready."}
        </Said>
      }
      footer={
        <AskFooter
          showBack={false}
          primary={{ label: toProject ? "Open the project" : "Open the workspace", onClick: open }}
        />
      }
      pane={<LaunchedPane outcome={outcome} />}
    />
  );
}

export function SummaryPage() {
  const { state, derived, secrets, org, launched, setLaunched } = useGuide();
  const navigate = useNavigate();
  const nothingToLaunch =
    state.repoIds.length === 0 || derived.services.every((s) => state.dropped.includes(s.id));

  const launch = useMutation({
    mutationKey: ["onboarding", "launch"],
    mutationFn: async (): Promise<LaunchOutcome> => {
      if (!org) throw new Error("No workspace");
      const plan = buildLaunchPlan({
        state,
        services: derived.services,
        envRows: derived.envRows,
        secrets,
        random: (bytes) => crypto.getRandomValues(bytes),
      });
      const result = await orpc.onboarding.launch.call(plan);
      // Also on a repeated launch: the first response may have been lost before
      // its invites went out, and re-inviting replaces a pending invite.
      const invites = await sendInvites(org.id, state.invites);
      return { projectSlug: result.projectSlug, invites };
    },
    onSuccess: setLaunched,
  });

  const finish = useMutation({
    mutationKey: ["onboarding", "finish"],
    mutationFn: async (): Promise<LaunchOutcome> => {
      if (!org) throw new Error("No workspace");
      await orpc.onboarding.finish.call();
      return { projectSlug: "", invites: await sendInvites(org.id, state.invites) };
    },
    onSuccess: (outcome) => {
      if (outcome.invites.length > 0) setLaunched(outcome);
      else if (org) void navigate({ to: "/$orgSlug", params: { orgSlug: org.slug } });
    },
  });

  if (launched && org) return <LaunchedView org={org} outcome={launched} />;

  const error = launch.error ?? finish.error;
  return (
    <GuideShell
      ask={
        <>
          {error ? (
            <Alert variant="destructive">
              <AlertDescription>{error.message}</AlertDescription>
            </Alert>
          ) : null}
          {nothingToLaunch ? (
            <Said tone="info">
              No repository was read, so there is no project to create yet. Finish to open the
              workspace.
            </Said>
          ) : (
            <Said tone="ok">Nothing runs until you launch. Open points don't block the rest.</Said>
          )}
        </>
      }
      footer={
        <AskFooter
          primary={
            nothingToLaunch
              ? { label: "Finish", onClick: () => finish.mutate(), pending: finish.isPending }
              : {
                  label: "Launch",
                  onClick: () => launch.mutate(),
                  pending: launch.isPending,
                  icon: <HugeiconsIcon icon={Rocket01Icon} strokeWidth={1.8} />,
                }
          }
        />
      }
      pane={<SummaryPane nothingToLaunch={nothingToLaunch} />}
    />
  );
}
