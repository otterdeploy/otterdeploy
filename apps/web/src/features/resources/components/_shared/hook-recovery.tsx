/**
 * A hook command failed, or nobody saw how it ended. Shown on that deployment:
 * what each command did, and the note that lets the service deploy again.
 */
import { useId, useState } from "react";

import { isDefinedError } from "@orpc/client";
import {
  blocksDeploys,
  type DeploymentRelease,
  recoveryNoteSchema,
  type ReleaseStep,
} from "@otterdeploy/shared/deployment-release";
import { idSchema } from "@otterdeploy/shared/id";
import { useMutation } from "@tanstack/react-query";

import { Button } from "@/shared/components/ui/button";
import { Textarea } from "@/shared/components/ui/textarea";
import { CLOCK_STAMP, clockFormatter, epochMsFromIso } from "@/shared/lib/clock";
import { orpc, queryClient } from "@/shared/server/orpc";

const stamp = clockFormatter(CLOCK_STAMP);

const PHASE: Record<ReleaseStep["phase"], string> = {
  "pre-deploy": "Pre-deploy",
  "post-deploy": "Post-deploy",
};

function stepOutcome(step: ReleaseStep): string {
  if (step.status === "succeeded") return "succeeded";
  if (step.status === "failed") return `failed, exit code ${step.exitCode ?? "unknown"}`;
  return step.status === "running" ? "running" : "outcome unknown";
}

function Confirmed({ by, at, note }: NonNullable<DeploymentRelease["acknowledged"]>) {
  const ms = epochMsFromIso(at);
  return (
    <div className="flex flex-col gap-1 text-[13px]">
      <p className="whitespace-pre-wrap">{note}</p>
      <p className="text-xs text-muted-foreground">
        Confirmed by {by}
        {ms === null ? "" : `, ${stamp(ms)}`}
      </p>
    </div>
  );
}

function ConfirmForm({ projectId, deploymentId }: { projectId: string; deploymentId: string }) {
  const noteId = useId();
  const [note, setNote] = useState("");
  const confirm = useMutation({
    ...orpc.deployment.confirmRecovery.mutationOptions(),
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: ["deployments"] }),
        queryClient.invalidateQueries({ queryKey: orpc.deployment.listByProject.key() }),
      ]),
  });
  const { error, isPending, isSuccess } = confirm;
  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        confirm.mutate({
          projectId: idSchema.project.parse(projectId),
          deploymentId: idSchema.deployment.parse(deploymentId),
          note: note.trim(),
        });
      }}
    >
      <label htmlFor={noteId} className="text-[13px] font-medium">
        What did you check or repair?
      </label>
      <Textarea
        id={noteId}
        required
        rows={2}
        value={note}
        disabled={isPending}
        onChange={(event) => setNote(event.target.value)}
      />
      {error ? (
        <p role="alert" className="text-[13px] text-destructive">
          {isDefinedError(error) ? error.message : "Could not confirm the repair. Try again."}
        </p>
      ) : null}
      <Button
        type="submit"
        size="sm"
        variant="outline"
        className="self-start"
        disabled={!recoveryNoteSchema.safeParse(note).success || isPending || isSuccess}
      >
        {isPending ? "Confirming…" : "Allow deploys again"}
      </Button>
    </form>
  );
}

export function HookRecovery({
  release,
  projectId,
  deploymentId,
}: {
  release: DeploymentRelease | null;
  projectId: string;
  deploymentId: string;
}) {
  if (release?.state !== "requires-attention") return null;
  return (
    <section
      aria-label="Deploy hooks"
      className="flex flex-col gap-3 rounded-lg bg-card p-4 ring-1 ring-foreground/10"
    >
      <div className="flex flex-col gap-1">
        <h3 className="text-sm font-medium">
          {blocksDeploys(release) ? "Deploys are on hold" : "Repair confirmed"}
        </h3>
        {blocksDeploys(release) ? (
          <p className="max-w-prose text-[13px] text-muted-foreground">
            A hook may have changed your database and nothing here can undo that. Check it before
            this service deploys again.
          </p>
        ) : null}
      </div>
      <ol className="flex flex-col gap-1 text-[13px]">
        {release.steps.map((step) => (
          <li key={`${step.phase}-${step.index}`} className="flex justify-between gap-4">
            <span>
              {PHASE[step.phase]} command {step.index + 1}
            </span>
            <span className="text-muted-foreground">{stepOutcome(step)}</span>
          </li>
        ))}
      </ol>
      {release.acknowledged ? (
        <Confirmed {...release.acknowledged} />
      ) : (
        <ConfirmForm projectId={projectId} deploymentId={deploymentId} />
      )}
    </section>
  );
}
