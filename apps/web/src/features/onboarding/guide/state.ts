/** The guide's persisted state: what was read and what the person decided. */
import * as z from "zod";

const appFinding = z.object({
  path: z.string(),
  framework: z.string().nullable(),
  dockerfile: z.object({ path: z.string(), exposedPorts: z.array(z.number()) }).nullable(),
  watchPatterns: z.array(z.string()),
  envKeys: z.array(z.string()),
  envTemplate: z.string().nullable(),
});
export type AppFinding = z.infer<typeof appFinding>;

const repoFinding = z.object({
  id: z.string(),
  fullName: z.string(),
  defaultBranch: z.string().nullable(),
  monorepo: z.string().nullable(),
  /** The deployable apps found; one entry with path "" for a single-app repo. */
  apps: z.array(appFinding),
  committedEnv: z.string().nullable(),
  error: z.string().nullable(),
});
export type RepoFinding = z.infer<typeof repoFinding>;

const decision = z.enum(["ok", "fixed", "later"]);
export type Decision = z.infer<typeof decision>;

const serviceFix = z.object({
  name: z.string().optional(),
  port: z.number().int().nullable().optional(),
  branch: z.string().optional(),
});
export type ServiceFix = z.infer<typeof serviceFix>;

export const guideStateSchema = z.object({
  repoIds: z.array(z.string()).catch([]),
  domainSkipped: z.boolean().catch(false),
  findings: z.record(z.string(), repoFinding).catch({}),
  readAt: z.string().nullable().catch(null),
  decisions: z.record(z.string(), decision).catch({}),
  /** Corrections the person typed for a service row; never a secret. */
  fixes: z.record(z.string(), serviceFix).catch({}),
  /** Plain (non-secret) env values the person typed. */
  envValues: z.record(z.string(), z.string()).catch({}),
  dropped: z.array(z.string()).catch([]),
  projectName: z.string().nullable().catch(null),
  invites: z.array(z.object({ email: z.string(), role: z.enum(["admin", "member"]) })).catch([]),
});
export type GuideState = z.infer<typeof guideStateSchema>;

export const emptyState = (): GuideState => guideStateSchema.parse({});

/** Read a stored state leniently: an unknown or damaged field falls back to
 *  its empty value instead of losing the rest of the guide. */
export function parseState(stored: unknown): GuideState {
  const parsed = guideStateSchema.safeParse(stored ?? {});
  return parsed.success ? parsed.data : emptyState();
}
