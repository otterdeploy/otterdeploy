/**
 * The release steps of one deployment: its pre-deploy and post-deploy hook
 * commands, each with what is known about how it ended. Exists only for
 * deployments whose service has hooks.
 */
import * as z from "zod";

export const releasePhaseSchema = z.enum(["pre-deploy", "post-deploy"]);
export type ReleasePhase = z.infer<typeof releasePhaseSchema>;

/** `requires-attention`: a command failed, or nobody saw how it ended. */
export const releaseStateSchema = z.enum([
  "pre-deploy",
  "deploying",
  "post-deploy",
  "complete",
  "requires-attention",
]);
export type ReleaseState = z.infer<typeof releaseStateSchema>;

export const releaseStepSchema = z.object({
  phase: releasePhaseSchema,
  index: z.number().int().nonnegative(),
  /** SHA-256 of the command. The command itself is not stored here. */
  commandDigest: z.string().regex(/^[a-f0-9]{64}$/),
  /** `unknown`: it was started and never reported back. */
  status: z.enum(["running", "succeeded", "failed", "unknown"]),
  exitCode: z.number().int().nullable(),
});
export type ReleaseStep = z.infer<typeof releaseStepSchema>;

export const deploymentReleaseSchema = z.object({
  state: releaseStateSchema,
  failedPhase: releasePhaseSchema.nullable(),
  errorMessage: z.string().nullable(),
  steps: z.array(releaseStepSchema),
  /** Set once somebody confirmed the repair, which lets the service deploy again. */
  acknowledged: z.object({ by: z.string(), at: z.iso.datetime(), note: z.string() }).nullable(),
});
export type DeploymentRelease = z.infer<typeof deploymentReleaseSchema>;

/** What the operator must write before a service may deploy again. */
export const recoveryNoteSchema = z
  .string()
  .trim()
  .min(10, "Say what you checked or repaired, in at least 10 characters.")
  .max(2000, "Keep the note under 2000 characters.");

/** Whether this release is what stops its service from deploying. */
export function blocksDeploys(release: DeploymentRelease | null | undefined): boolean {
  return release?.state === "requires-attention" && release.acknowledged === null;
}
