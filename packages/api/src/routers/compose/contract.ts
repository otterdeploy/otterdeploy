import { oc } from "@orpc/contract";
import * as z from "zod";

import { projectRefs } from "../../authz/project-refs";
/**
 * oRPC contract for `type: compose` resources: a Docker Compose stack. See
 * docs/designs/compose.md.
 */
import { capabilityName } from "../../lib/capabilities";
import { environmentIdField, projectIdField, resourceIdField } from "../project/contract/shared";

const tag = "compose";
const basePath = "/projects/{projectId}/compose";

const composeServiceSummarySchema = z.object({
  name: z.string(),
  image: z.string().nullable(),
  hasBuild: z.boolean(),
  ports: z.array(z.number()),
  // Older rows (pre-volumes) won't carry this. Default to [] so the view
  // validates against historical data without a migration.
  volumes: z.array(z.string()).default([]),
});

const composeExposedSchema = z.object({
  service: z.string(),
  port: z.number().int(),
  domain: z.string(),
});

const composeViewSchema = z.object({
  resourceId: resourceIdField,
  name: z.string(),
  source: z.enum(["inline", "git"]),
  composeContent: z.string().nullable(),
  stackName: z.string(),
  services: z.array(composeServiceSummarySchema),
  /** Which service:port pairs are published, and on what domain. */
  exposed: z.array(composeExposedSchema).default([]),
  /** An installation administrator granted this stack the Docker socket. */
  dockerSocketGranted: z.boolean().default(false),
  /** Linux capabilities beyond Docker's own set that one allowed this stack. */
  grantedCapabilities: z.array(z.string()).default([]),
});

/** One stack, with every file it is made of. Left off `list`: a stack's config
 *  files can be large and nothing that lists stacks reads them. */
const composeDetailSchema = composeViewSchema.extend({
  /** Which entry of `files` is the compose file. Null for a single-file stack. */
  composePath: z.string().nullable(),
  /** The tree of a multi-file inline stack, compose file included. */
  files: z.array(z.object({ path: z.string(), content: z.string() })),
  /** What the saved file asks for and does not get. */
  warnings: z.array(z.string()),
});

/** Stateless parse for the wizard preview, never touches the DB. */
const parsePreviewSchema = z.object({
  valid: z.boolean(),
  error: z.string().nullable(),
  /** 1-based line/column of a YAML syntax error, when known. */
  errorLine: z.number().nullable(),
  errorColumn: z.number().nullable(),
  /** Compose's top-level `name:`, if the file declares one. */
  name: z.string().nullable(),
  /** `${VAR}` refs the file uses, the wizard asks the user to fill these in. */
  vars: z.array(
    z.object({
      name: z.string(),
      default: z.string().nullable(),
      /** The project bag (main environment) already holds this key. The new
       *  stack keeps its own value; the project's is not touched. */
      inProject: z.boolean().default(false),
    }),
  ),
  services: z.array(composeServiceSummarySchema),
  warnings: z.array(z.string()),
});

const deployResultSchema = z.object({
  ok: z.boolean(),
  error: z.string().nullable(),
  status: z.string(),
  /** What the deploy leaves as it is although the file says otherwise. */
  warnings: z.array(z.string()).optional(),
});

/**
 * One variable a stack's `${VAR}` refs can see, and the scope that supplies it
 *. `stack` rows are the stack's own; the rest are refs in its files
 * that the stack does not set itself, resolved at deploy from the project bag
 * of its environment (`project`), the file's `:-default` (`default`), or
 * nowhere (`missing`, interpolates empty). Only `stack` rows carry a value; a
 * sealed one's is "".
 */
const stackVariableSchema = z.object({
  key: z.string(),
  scope: z.enum(["stack", "project", "default", "missing"]),
  value: z.string(),
  isSecret: z.boolean(),
  sealed: z.boolean(),
  /** A `stack` row whose key the project bag also holds. This stack uses its
   *  own value; the project's is untouched and reaches everything else. */
  overridesProject: z.boolean(),
});

// Compose `${VAR}` names are author-chosen (a file may use `${db_password}`),
// so keys are only required to be valid interpolation names.
const stackVariableKey = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "Not a valid variable name");

const sharedErrors = {
  NOT_FOUND: { status: 404, message: "Compose resource or project not found" as const },
  CONFLICT: { status: 409, message: "A resource with that name already exists" as const },
  INVALID_INPUT: { status: 422, message: "Invalid compose file" as const },
};

export const composeContract = {
  // Stateless: validate + summarize a pasted file for the wizard preview.
  parse: oc
    .meta({ path: `${basePath}/parse`, tag, method: "POST" })
    .input(z.object({ projectId: projectIdField, content: z.string() }))
    .output(parsePreviewSchema),

  list: oc
    .meta({ path: basePath, tag, method: "GET" })
    .input(z.object({ projectId: projectIdField }))
    .output(z.array(composeViewSchema)),

  get: oc
    .errors({ NOT_FOUND: sharedErrors.NOT_FOUND })
    .meta({ path: `${basePath}/{resourceId}`, tag, method: "GET" })
    .input(z.object({ projectId: projectIdField, resourceId: resourceIdField }))
    .output(composeDetailSchema),

  create: oc
    .errors({
      NOT_FOUND: sharedErrors.NOT_FOUND,
      CONFLICT: sharedErrors.CONFLICT,
      INVALID_INPUT: sharedErrors.INVALID_INPUT,
    })
    .meta({ path: basePath, tag, method: "POST" })
    .input(
      z.object({
        projectId: projectIdField,
        /** Environment to create the stack in. Omitted = the project's main
         *  environment. Must be one of this project's. */
        environmentId: environmentIdField.optional(),
        /** Optional, derived from the file's `name:` / first service / repo. */
        name: z.string().max(63).optional(),
        /** `inline` = paste the file; `git` = build it from the project repo. */
        source: z.enum(["inline", "git"]).default("inline"),
        /** Required for `inline` (single-file). */
        composeContent: z.string().optional(),
        /** Multi-file inline stack: the compose file + supporting files
         *  (Dockerfiles/build contexts, env_file targets, bind-mounted scripts).
         *  When set, `composePath` names which entry is the compose file. */
        files: z
          .array(
            z.object({
              path: z.string(),
              content: z.string(),
              /** Resolve `${VAR}` in `content` at materialize time. Off by
               *  default so a pasted script keeps its own `${…}`; templates
               *  set it for configs holding per-install values. */
              interpolate: z.boolean().optional(),
            }),
          )
          .optional(),
        /** Bound repo id (git source). The repo picker's selection. Clones via
         *  the GitHub App installation token, so private repos work. Preferred
         *  over `gitRepoUrl`. */
        gitRepoId: z.string().optional(),
        /** Public GitHub repo URL (git source): legacy paste path; used when no
         *  `gitRepoId` is bound. */
        gitRepoUrl: z.string().optional(),
        /** Branch (git source; default the repo's main). */
        gitRef: z.string().optional(),
        /** Path to the compose file within `sourceSubdir` (git source; default
         *  auto-detect compose.yml / docker-compose.yml). */
        composePath: z.string().optional(),
        /** Root directory within the repo the stack builds from (git source;
         *  the compose file + `build:` contexts resolve relative to it). */
        sourceSubdir: z.string().optional(),
        /** Values for the file's `${VAR}` refs, written as project variables. */
        variables: z
          .array(
            z.object({
              key: z.string(),
              value: z.string(),
              secret: z.boolean().optional(),
            }),
          )
          .default([]),
        /** `service:port` pairs to publish a domain for. `domain` names the
         *  public host to publish at; omitted = mint the generated one. */
        exposed: z
          .array(
            z.object({
              service: z.string(),
              port: z.number().int().min(1).max(65_535),
              domain: z.string().optional(),
            }),
          )
          .default([]),
        /** The machine every service in this stack runs on. Omitted / null =
         *  let the scheduler place them, which stays the default.
         *
         *  Stack-level rather than per-service because a stack is deployed as
         *  a unit and its children talk to each other over the project
         *  network; splitting one across boxes is a mesh question, not a
         *  create-form one. A single child can still be moved afterwards from
         *  its own Settings tab, which remains the only surface that CHANGES
         *  placement. */
        placementServerId: z.string().nullable().optional(),
        /** Deploy immediately after create (default true). */
        deploy: z.boolean().default(true),
      }),
    )
    .output(
      z.object({
        resourceId: resourceIdField,
        services: z.array(composeServiceSummarySchema),
        warnings: z.array(z.string()),
        deploy: deployResultSchema,
      }),
    ),

  redeploy: oc
    .errors({ NOT_FOUND: sharedErrors.NOT_FOUND })
    .meta({ path: `${basePath}/{resourceId}/redeploy`, tag, method: "POST" })
    .meta(projectRefs({ actionId: "none" }))
    .input(
      z.object({
        projectId: projectIdField,
        resourceId: resourceIdField,
        /** Names one press of the button: a request that arrives again with
         *  the same id changes nothing. */
        actionId: z.string().min(1).max(100).optional(),
      }),
    )
    .output(deployResultSchema),

  // Tears the stack down immediately: services, routes, record, and (by
  // default) the named volumes it mounted. `keepVolumes` leaves the volumes
  // on the host for a later stack under the same name to re-adopt, which is
  // also how a bundled database keeps its OLD password (see ./volumes.ts).
  delete: oc
    .errors({ NOT_FOUND: sharedErrors.NOT_FOUND })
    .meta({ path: `${basePath}/{resourceId}`, tag, method: "DELETE" })
    .input(
      z.object({
        projectId: projectIdField,
        resourceId: resourceIdField,
        keepVolumes: z.boolean().optional(),
      }),
    )
    .output(z.object({ ok: z.boolean() })),

  // Replace the stored compose YAML of an INLINE stack (and any of the files
  // beside it), re-parse it, and keep the project manifest in lockstep. Takes
  // effect on the next redeploy. JSON or one-line YAML is stored as readable
  // YAML. Git stacks are rejected. Their file lives in the repo.
  updateContent: oc
    .errors({
      NOT_FOUND: sharedErrors.NOT_FOUND,
      INVALID_INPUT: sharedErrors.INVALID_INPUT,
    })
    .meta({ path: `${basePath}/{resourceId}/content`, tag, method: "POST" })
    .input(
      z.object({
        projectId: projectIdField,
        resourceId: resourceIdField,
        composeContent: z.string().min(1),
        /** New content for files the stack already has, by path. Files left
         *  out are kept; a path the stack does not have is refused. */
        files: z.array(z.object({ path: z.string(), content: z.string() })).optional(),
      }),
    )
    .output(composeDetailSchema),

  // Grant (or revoke) the host's Docker socket to ONE stack. The
  // socket is root on the host and every tenant on it, so this is an
  // installation administrator's decision, never an organization role's, and
  // it is audited like every mutation. Takes effect on the stack's next deploy;
  // a revoke also stops any child redeploy from carrying the socket.
  setDockerSocketGrant: oc
    .errors({ NOT_FOUND: sharedErrors.NOT_FOUND })
    .meta({ path: `${basePath}/{resourceId}/docker-socket-grant`, tag, method: "POST" })
    .input(
      z.object({
        projectId: projectIdField,
        resourceId: resourceIdField,
        granted: z.boolean(),
      }),
    )
    .output(composeViewSchema),

  // The same decision for Linux capabilities (`cap_add`) beyond those Docker
  // gives every container, by name. Replaces the list; empty takes all back.
  setCapabilityGrant: oc
    .errors({ NOT_FOUND: sharedErrors.NOT_FOUND })
    .meta({ path: `${basePath}/{resourceId}/capability-grant`, tag, method: "POST" })
    .input(
      z.object({
        projectId: projectIdField,
        resourceId: resourceIdField,
        capabilities: z.array(
          z.string().refine((name) => capabilityName(name) === name, "Not a Linux capability"),
        ),
      }),
    )
    .output(composeViewSchema),

  // A stack's OWN variables: what its `${VAR}` refs resolve against
  // before the project bag. Writes never touch the project's variables.
  // Takes effect on the stack's next deploy.
  listVariables: oc
    .errors({ NOT_FOUND: sharedErrors.NOT_FOUND })
    .meta({ path: `${basePath}/{resourceId}/variables`, tag, method: "GET" })
    .input(z.object({ projectId: projectIdField, resourceId: resourceIdField }))
    .output(z.array(stackVariableSchema)),

  setVariable: oc
    .errors({ NOT_FOUND: sharedErrors.NOT_FOUND })
    .meta({ path: `${basePath}/{resourceId}/variables`, tag, method: "PUT" })
    .input(
      z.object({
        projectId: projectIdField,
        resourceId: resourceIdField,
        key: stackVariableKey,
        value: z.string(),
        isSecret: z.boolean().optional(),
        /** Write-only from here on. Sticky: a sealed key never unseals. */
        sealed: z.boolean().optional(),
      }),
    )
    .output(stackVariableSchema),

  deleteVariable: oc
    .errors({ NOT_FOUND: sharedErrors.NOT_FOUND })
    .meta({ path: `${basePath}/{resourceId}/variables/{key}`, tag, method: "DELETE" })
    .input(
      z.object({ projectId: projectIdField, resourceId: resourceIdField, key: stackVariableKey }),
    )
    .output(z.object({ ok: z.boolean() })),
};
