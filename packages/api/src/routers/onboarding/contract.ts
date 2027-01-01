/**
 * The first-run onboarding guide.
 *
 * The guide reads what it can (this server, the repositories the person picks,
 * the base domain's DNS) through the procedures that already own those reads,
 * and asks the person to confirm or correct each finding. This contract only
 * carries what is new: where the person is in the guide, so it resumes on any
 * device, and the launch that turns the confirmed plan into a project.
 */
import { oc } from "@orpc/contract";
import { parseRepoRef } from "@otterdeploy/shared/repo-ref";
import * as z from "zod";

import { zJsonObject } from "../../lib/z-json";

/** Every page of the guide, in order. The web owns the copy; the API only
 *  needs the names to validate a resume point. */
export const ONBOARDING_PAGES = [
  "workspace",
  "repos",
  "domain",
  "reading",
  "services",
  "env",
  "project",
  "team",
  "summary",
] as const;
export type OnboardingPage = (typeof ONBOARDING_PAGES)[number];

const resourceName = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,62}$/, "Lowercase letters, digits and dashes, starting with a letter");

const envKey = z.string().regex(/^[A-Z_][A-Z0-9_]*$/, "UPPER_SNAKE_CASE");

const launchServiceSchema = z.object({
  name: resourceName,
  /** owner/name, resolved against the workspace's GitHub installations. */
  repo: z.string().refine((repo) => !/\s/.test(repo) && parseRepoRef(repo) !== null, "owner/name"),
  branch: z.string().min(1).nullable(),
  /** Directory inside the repo the service builds from; null = the root. */
  sourceSubdir: z.string().min(1).nullable(),
  builder: z.enum(["auto", "dockerfile"]),
  dockerfilePath: z.string().min(1).nullable(),
  /** The port the app listens on; null publishes nothing. */
  port: z.number().int().min(1).max(65535).nullable(),
  watchPatterns: z.array(z.string().min(1)).max(64),
  env: z.record(envKey, z.string()),
  /** Keys in `env` that are secrets (display only; all values are encrypted). */
  secrets: z.array(envKey),
});

const launchDatabaseSchema = z.object({
  name: resourceName,
  engine: z.enum(["postgres", "redis"]),
});

const launchInput = z.object({
  projectName: z.string().trim().min(1).max(64),
  services: z.array(launchServiceSchema).min(1).max(16),
  databases: z.array(launchDatabaseSchema).max(8),
});
export type LaunchInput = z.infer<typeof launchInput>;

const progressOutput = z.object({
  /** The page to resume on; null when the workspace has no guide row. */
  page: z.enum(ONBOARDING_PAGES).nullable(),
  state: zJsonObject,
  launchedAt: z.date().nullable(),
  /** The project launch created, once it has. */
  projectSlug: z.string().nullable(),
});

const launchOutput = z.object({
  projectId: z.string(),
  projectSlug: z.string(),
  /** True when this call found an earlier launch and returned its project. */
  alreadyLaunched: z.boolean(),
});

export const onboardingContract = {
  get: oc
    .meta({ path: "/onboarding", tag: "onboarding", method: "GET" })
    .errors({ NOT_FOUND: { status: 404, message: "Organization not found" as const } })
    .output(progressOutput),

  save: oc
    // Autosave of the guide's progress, not an admin action: kept out of the
    // audit log (see authz/procedure-trace.ts).
    .meta({ path: "/onboarding", tag: "onboarding", method: "PUT", audit: false })
    .errors({ CONFLICT: { status: 409, message: "The guide was already launched" as const } })
    .input(z.object({ page: z.enum(ONBOARDING_PAGES), state: zJsonObject }))
    .output(z.object({ ok: z.literal(true) })),

  /** Close the guide without a project: the person read nothing to deploy. */
  finish: oc
    .meta({ path: "/onboarding/finish", tag: "onboarding", method: "POST" })
    .output(z.object({ ok: z.literal(true) })),

  launch: oc
    .meta({ path: "/onboarding/launch", tag: "onboarding", method: "POST" })
    .errors({
      INVALID_PLAN: { status: 400, message: "The plan is not a valid project" as const },
      REPO_NOT_FOUND: {
        status: 400,
        message: "A repository is not connected to this workspace" as const,
        data: z.object({ repo: z.string() }),
      },
      CONFLICT: { status: 409, message: "Could not find a free project slug" as const },
      APPLY_FAILED: { status: 500, message: "Creating the project failed" as const },
    })
    .input(launchInput)
    .output(launchOutput),
};
