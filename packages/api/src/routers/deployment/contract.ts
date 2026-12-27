/**
 * Project-wide deployment feed: the cross-resource complement to
 * `project.resource.deployments.list` (which is scoped to one resource).
 * One row per deploy across every base resource in the project, newest
 * first, with the resource's name/kind joined in so the table can render
 * without N follow-up reads.
 *
 * Reuses `deploymentSchema` field-for-field (same status/reason vocabulary);
 * only the live task-derived counts are dropped. Task counts and restart
 * counts would require a docker round-trip per resource on every poll and the
 * per-resource tab already surfaces them.
 */

import { oc } from "@orpc/contract";
import { recoveryNoteSchema } from "@otterdeploy/shared/deployment-release";
import { ID_PREFIX, zSlug } from "@otterdeploy/shared/id";
import * as z from "zod";

import { deploymentSchema } from "../project/contract/deployments";
import {
  basePath,
  deploymentIdField,
  environmentIdField,
  projectIdField,
  projectNotFoundErrors,
  resourceIdField,
  tag,
} from "../project/contract/shared";

const projectDeploymentListItemSchema = deploymentSchema
  .omit({
    taskCount: true,
    failedTaskCount: true,
    runningTaskCount: true,
    restartCount: true,
    restartMaxAttempts: true,
  })
  .extend({
    resourceName: z.string(),
    resourceKind: z.enum(["database", "service", "compose"]),
    /** Display name of the environment the resource lives in. NULL-stamped
     *  rows resolve to the project's main environment name server-side. */
    environmentName: z.string(),
    /** Is this the resource's newest base deployment? Drives rollback
     *  eligibility client-side (only non-latest settled deploys roll back). */
    isLatest: z.boolean(),
    /** Is this the deployment its resource is serving right now? Not the same
     *  as `isLatest`: while a newer deploy rolls out, the previous one is
     *  still the one serving. */
    isServing: z.boolean(),
  });

/**
 * Status filter. Matches the status the list *shows*, not the raw stored row
 * (see `listedStatus`): `building` is everything still in progress (queued,
 * building, starting), `failed` everything that broke (failed or crashed),
 * `serving` the deployment each resource is serving right now; the rest match
 * that status exactly.
 */
const statusFilterField = z.enum([
  "building",
  "running",
  "failed",
  "cancelled",
  "superseded",
  "removed",
  "serving",
]);

const listDeploymentsByProjectInput = z.object({
  projectId: projectIdField,
  /** Scope to one resource's deployments. Omitted → whole project. */
  resourceId: resourceIdField.optional(),
  status: statusFilterField.optional(),
  /** Scope to one environment's resources. Omitted → every environment.
   *  `environmentIsMain` must accompany it: main additionally owns
   *  NULL-stamped resource rows (see `inEnvironmentScope`). */
  environmentId: environmentIdField.optional(),
  environmentIsMain: z.boolean().default(false),
  /** Case-insensitive substring over sha, commit message, author, resource
   *  name, and image ref. */
  q: z.string().max(200).optional(),
  /** Only deployments credited to these people (by display name: the person
   *  who triggered it, or for a push the commit's author). */
  people: z.array(z.string().min(1).max(200)).max(25).optional(),
  /** Also (or only, with no `people`) deployments with nobody behind them: an
   *  API key, an automation. */
  automatic: z.boolean().optional(),
  /** Only deployments created at/after this instant. Omitted → all time. */
  since: z.iso.datetime().optional(),
  limit: z.number().int().min(1).max(500).default(50),
  offset: z.number().int().min(0).default(0),
});

/**
 * Headline figures for the stats strip. Computed over every filter EXCEPT
 * `status`: the status select narrows the table while the strip keeps
 * describing the whole filtered window (a strip that reads "100% failed"
 * whenever the Failed filter is on would be noise, not information).
 */
const projectDeploymentStatsSchema = z.object({
  /** Deployments in the filtered window (status filter excluded). */
  windowTotal: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  inFlight: z.number().int().nonnegative(),
  /** Rows in scope that are the deployment their resource is serving. */
  serving: z.number().int().nonnegative(),
  /** Median wall time of completed deploys; null when none completed. */
  medianDurationMs: z.number().int().nonnegative().nullable(),
});

const listDeploymentsByProjectOutput = z.object({
  items: z.array(projectDeploymentListItemSchema),
  /** Total rows matching the filters (ignores limit/offset): powers the
   *  pagination range. */
  total: z.number().int().nonnegative(),
  stats: projectDeploymentStatsSchema,
  /** What each resource in scope (resource and environment filters only) is
   *  serving, whether or not that deployment started inside the window. */
  serving: z.array(
    z.object({
      resourceId: resourceIdField,
      deploymentId: deploymentIdField,
      gitSha: z.string().nullable(),
      sourceSha: z.string().nullable(),
      image: z.string(),
      completedAt: z.string().nullable(),
      createdAt: z.string(),
    }),
  ),
  /** Who the deploys in scope are credited to, before the person filter: the
   *  options a person filter can offer. */
  facets: z.object({
    people: z.array(
      z.object({
        name: z.string(),
        image: z.string().nullable(),
        count: z.number().int().nonnegative(),
      }),
    ),
    automatic: z.number().int().nonnegative(),
  }),
});

/**
 * Org-wide in-flight work. Counts are over ALL matching rows, `items` is capped
 * by `limit`, so a header pill can say "23 queued" while the popover lists the
 * first page, rather than under-reporting to whatever fits on screen.
 */
const deployActivityOutput = z.object({
  items: z.array(
    z.object({
      id: deploymentIdField,
      resourceId: resourceIdField,
      resourceName: z.string(),
      projectId: projectIdField,
      // Branded, not bare `string`: this feeds route params, and the brand is
      // what stops an org slug being passed where a project slug belongs.
      projectSlug: zSlug(ID_PREFIX.project),
      projectName: z.string(),
      /** Environment slug the build belongs to, or null for the project's
       *  main environment (which is stored unstamped).
       *
       *  The header lists builds across EVERY environment, so a row's link has
       *  to switch environment as well as project. Without it, clicking a
       *  staging build while viewing production navigated to a resource id
       *  that genuinely does not exist in the environment being viewed, and
       *  the panel answered "Resource not found" about a build it was
       *  simultaneously showing as running. */
      environmentSlug: z.string().nullable(),
      status: z.enum(["pending", "building"]),
      reason: z.string(),
      gitRef: z.string().nullable(),
      createdAt: z.iso.datetime(),
    }),
  ),
  building: z.number().int().nonnegative(),
  queued: z.number().int().nonnegative(),
  /** Queued work with no active build consuming it, on ANY lane: every
   *  builder is down. */
  builderStalled: z.boolean(),
  /**
   * Per-deploy-lane queue occupancy (packages/jobs/src/lanes.ts). Single-lane
   * installs see just "default"; multi-builder installs get one entry per
   * lane so the UI can say where a backlog lives. Optional: omitted when the
   * queue backend can't be read, and only computed while a backlog exists.
   */
  lanes: z
    .array(
      z.object({
        lane: z.string(),
        active: z.number().int().nonnegative(),
        queued: z.number().int().nonnegative(),
      }),
    )
    .optional(),
});

export const deploymentContract = {
  /**
   * What is queued or building across the whole org, right now. Polled by the
   * header activity indicator, which is why it is deliberately cheap: no docker
   * round-trips, no snapshot column, no history.
   */
  activity: oc
    .meta({
      path: `${basePath}/activity`,
      tag,
      method: "GET",
    })
    .input(z.object({ limit: z.number().int().min(1).max(50).default(20) }))
    .output(deployActivityOutput),

  /**
   * Stop an in-flight build. 404 covers "no such deployment" and "not your
   * org" alike; 409 is the honest answer for a deploy that already settled.
   * Including one that settled in the moment between the click and the write.
   */
  cancel: oc
    .errors({
      NOT_FOUND: { status: 404 as const, message: "Deployment not found" as const },
      CONFLICT: { status: 409 as const, message: "Deployment is not in flight" as const },
    })
    .meta({
      path: `${basePath}/deployments/{deploymentId}/cancel`,
      tag,
      method: "POST",
    })
    .input(z.object({ deploymentId: deploymentIdField }))
    .output(
      z.object({
        id: deploymentIdField,
        status: z.literal("cancelled"),
        killedHelper: z.boolean(),
        dequeued: z.boolean(),
      }),
    ),

  /**
   * Confirm that a failed or cut-off hook has been dealt with, so the service
   * may deploy again. Records who and why; repairs nothing by itself.
   */
  confirmRecovery: oc
    .errors({
      NOT_FOUND: { status: 404 as const, message: "Release not found" as const },
      CONFLICT: { status: 409 as const, message: "This release cannot be confirmed" },
    })
    .meta({
      path: `${basePath}/{projectId}/deployments/{deploymentId}/confirm-recovery`,
      tag,
      method: "POST",
    })
    .input(
      z.object({
        projectId: projectIdField,
        deploymentId: deploymentIdField,
        note: recoveryNoteSchema,
      }),
    )
    .output(z.object({ id: deploymentIdField })),

  listByProject: oc
    .errors(projectNotFoundErrors)
    .meta({
      path: `${basePath}/{projectId}/deployments`,
      tag,
      method: "GET",
    })
    .input(listDeploymentsByProjectInput)
    .output(listDeploymentsByProjectOutput),
};
