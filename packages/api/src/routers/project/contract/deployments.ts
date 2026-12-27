/**
 * Deployment history schemas + slice.
 *
 * One row = one logical "push" of the resource. Each create / env-change /
 * redeploy inserts a row + tags the swarm spec; tasks group under their
 * deployment via the `otterdeploy.deployment.id` label on the task's spec.
 */

import { eventIterator, oc } from "@orpc/contract";
import { deploymentReleaseSchema } from "@otterdeploy/shared/deployment-release";
import { ID_PREFIX, zId } from "@otterdeploy/shared/id";
import * as z from "zod";

import { resourceLogEventSchema } from "./logs";
import { serviceTaskSchema } from "./service-tasks";
import { basePath, resourceNotFoundErrors, tag } from "./shared";
import { deploymentIdField, projectIdField, resourceIdField } from "./shared";

/**
 * A swarm task under one specific deployment. Extends the shared service-task
 * shape with the (project, resource, deployment) ids so the client collection
 * can scope subsets by them via `where` filters (loadSubset). The sibling
 * service-task endpoints keep the plain `serviceTaskSchema`.
 */
const deploymentTaskSchema = serviceTaskSchema.extend({
  projectId: projectIdField,
  resourceId: resourceIdField,
  deploymentId: deploymentIdField,
});

export const deploymentSchema = z.object({
  id: deploymentIdField,
  projectId: projectIdField,
  resourceId: resourceIdField,
  /** The PR preview this row belongs to; null for base rows. A deep-linked
   *  client uses it to recover the preview scope its URL lost. */
  previewId: zId(ID_PREFIX.preview).nullable(),
  image: z.string(),
  reason: z.enum([
    "create",
    "redeploy",
    "env-change",
    "image-change",
    "restart",
    "git-push",
    "rollback",
  ]),
  // `crashed`/`starting`/`paused` are derived-only (computed live from task
  // states / the service's pause marker), never stored DB values; see
  // DerivedDeploymentStatus.
  status: z.enum([
    "pending",
    "building",
    "starting",
    "running",
    "crashed",
    "paused",
    "failed",
    "cancelled",
    "superseded",
    "removed",
  ]),
  errorMessage: z.string().nullable(),
  /** The hook commands it ran. Null when its service has no hooks. */
  release: deploymentReleaseSchema.nullable(),
  taskCount: z.number().int(),
  failedTaskCount: z.number().int(),
  runningTaskCount: z.number().int(),
  // Restart-policy attempts observed on the live container (docker
  // RestartCount, or swarm failed-task count) and the configured cap.
  // restartMaxAttempts null = unlimited.
  restartCount: z.number().int().nullable(),
  restartMaxAttempts: z.number().int().nullable(),
  // Git provenance, populated when the deploy was built from a repo
  // (reason="git-push" or a git-sourced service). Null for image-only /
  // database deployments. Surfaced in the "Deployed from" block of the
  // deployment Details tab.
  gitSha: z.string().nullable(),
  gitRef: z.string().nullable(),
  gitCommitMessage: z.string().nullable(),
  gitCommitAuthor: z.string().nullable(),
  /** Avatar URL of the GitHub user who pushed. The card shows their face. */
  gitCommitAuthorAvatar: z.string().nullable(),
  // Content hash of an uploaded source tarball (source:"upload"): the upload
  // analog of gitSha. Null for git / image-only deploys.
  sourceSha: z.string().nullable(),
  /** Who asked for this deployment (clicked Deploy, applied the manifest).
   *  Null when nobody did by hand: a git push, an API key. Not the commit
   *  author, who wrote the code and is often a bot. */
  triggeredBy: z.object({ name: z.string(), image: z.string().nullable() }).nullable(),
  completedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const deploymentListInput = z.object({
  projectId: projectIdField,
  resourceId: resourceIdField,
  /** Scope to one PR preview's deployments. Omitted → base rows only. */
  previewId: zId(ID_PREFIX.preview).optional(),
  /** Resolve the scope FROM this deployment: the listing this row belongs to
   *  (its preview's rows, or the base rows when it has no preview). Lets a
   *  deep link to a preview deployment load without knowing the preview id —
   *  base rows deliberately exclude preview rows, so without this a shared /
   *  reopened URL that lost its `previewId` spins forever. Ignored when
   *  `previewId` is given. */
  deploymentId: deploymentIdField.optional(),
});

const deploymentTasksInput = z.object({
  projectId: projectIdField,
  resourceId: resourceIdField,
  deploymentId: deploymentIdField,
});

const deploymentLogsTailInput = z.object({
  projectId: projectIdField,
  resourceId: resourceIdField,
  deploymentId: deploymentIdField,
  tail: z.number().int().min(0).max(2000).optional().default(500),
});

/**
 * One line of the builder pipeline's output (git clone → build → push),
 * persisted in `deployment_log` and live-published over Redis. `seq` is the
 * DB insert-order id for scrollback rows (the event-iterator id used for
 * `lastEventId` resume) and null for live lines that haven't been flushed to
 * the DB yet. Distinct from `resourceLogEventSchema` (docker task tails),
 * which has no durable sequence.
 */
const deploymentBuildLogEventSchema = z.object({
  seq: z.number().int().nullable(),
  stream: z.enum(["stdout", "stderr", "system"]),
  line: z.string(),
  ts: z.string(),
});

const deploymentBuildLogsInput = z.object({
  deploymentId: deploymentIdField,
});

export const deploymentsContractSlice = {
  // Deployment history: one row per `docker service create / update`
  // we did. Status is live-derived from underlying tasks.
  list: oc
    .errors(resourceNotFoundErrors)
    .meta({
      path: `${basePath}/{projectId}/resources/{resourceId}/deployments`,
      tag,
      method: "GET",
    })
    .input(deploymentListInput)
    .output(z.array(deploymentSchema)),

  // Tasks scheduled under one specific deployment (matched by the
  // `otterdeploy.deployment.id` label on each task's container spec).
  tasks: oc
    .errors(resourceNotFoundErrors)
    .meta({
      path: `${basePath}/{projectId}/resources/{resourceId}/deployments/{deploymentId}/tasks`,
      tag,
      method: "GET",
    })
    .input(deploymentTasksInput)
    .output(z.array(deploymentTaskSchema)),

  // Streaming logs aggregated across every task under a deployment.
  // Powers the Deploy Logs tab in the deployment-detail route.
  logs: {
    tail: oc
      .errors(resourceNotFoundErrors)
      .meta({
        path: `${basePath}/{projectId}/resources/{resourceId}/deployments/{deploymentId}/logs`,
        tag,
        method: "GET",
      })
      .input(deploymentLogsTailInput)
      .output(eventIterator(resourceLogEventSchema)),
  },

  // Streaming logs from the BUILD pipeline (git clone → build → push) the
  // builder publishes via Redis + persists in `deployment_log`. Powers the
  // Build Logs tab. Keyed by deploymentId alone. Org ownership is derived
  // from the deployment row. Supports `lastEventId` resume via the line seq.
  buildLogs: {
    stream: oc
      .errors(resourceNotFoundErrors)
      .meta({
        path: `${basePath}/deployments/{deploymentId}/build-logs`,
        tag,
        method: "GET",
      })
      .input(deploymentBuildLogsInput)
      .output(eventIterator(deploymentBuildLogEventSchema)),
  },
};
