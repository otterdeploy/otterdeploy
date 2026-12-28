/**
 * A stack child's variables follow its compose file until someone changes them
 * on the service (./env-follow-plan.ts decides which is which).
 *
 * They used to be copied once, when the child was created. Editing the file and
 * redeploying then changed nothing, and nothing said so.
 */
import type { OrganizationId, ProjectId, ResourceId } from "@otterdeploy/shared/id";

import { db } from "@otterdeploy/db";
import { composeChildEnv, deployment, serviceResource } from "@otterdeploy/db/schema/project";
import { isSecretKey } from "@otterdeploy/shared/env-var-kind";
import { Result } from "better-result";
import { and, desc, eq, inArray, lte } from "drizzle-orm";
import * as z from "zod";

import { decryptEnvValue, encryptEnvValue } from "../../lib/env-crypto";
import { parseCompose, type ParsedCompose } from "../../stack/compose";
import { syncManifestServiceEnv } from "../project/manifest";
import { deleteServiceEnvVar, listServiceEnvVars, upsertServiceEnvVar } from "../service/queries";
import { type EnvFollowPlan, planEnvFollow } from "./env-follow-plan";
import { fileEnvOf } from "./reconcile-map";
import { rewriteSiblingHosts, siblingRenames } from "./sibling-hosts";

const envSchema = z.record(z.string(), z.string());
type Env = Record<string, string>;

/** The part of a stack deploy this needs. */
export interface EnvFollowInput {
  stackResourceId: ResourceId;
  parsed: ParsedCompose;
  projectVars: Env;
}

interface Child {
  composeService: string;
  resourceId: ResourceId;
  internalHostname: string;
  createdAt: Date;
}

interface ChildPlan extends EnvFollowPlan {
  child: Child;
  file: Env;
}

async function childrenOf(stackResourceId: ResourceId): Promise<Child[]> {
  const rows = await db
    .select({
      composeService: serviceResource.composeService,
      resourceId: serviceResource.resourceId,
      internalHostname: serviceResource.internalHostname,
      createdAt: serviceResource.createdAt,
    })
    .from(serviceResource)
    .where(eq(serviceResource.stackId, stackResourceId));
  return rows.flatMap((row) =>
    row.composeService ? [{ ...row, composeService: row.composeService }] : [],
  );
}

/** What the file gives each of its services, a renamed sibling's address
 *  included, by compose service. */
function fileEnvs(
  parsed: ParsedCompose,
  projectVars: Env,
  children: readonly Child[],
): Map<string, Env> {
  const renames = siblingRenames(children);
  return new Map(
    parsed.services.map((svc) => {
      const env = Object.entries(fileEnvOf(svc, projectVars));
      return [
        svc.name,
        Object.fromEntries(env.map(([k, v]) => [k, rewriteSiblingHosts(k, v, renames)])),
      ];
    }),
  );
}

async function recordedEnv(children: readonly Child[]): Promise<Map<ResourceId, Env>> {
  if (children.length === 0) return new Map();
  const rows = await db
    .select()
    .from(composeChildEnv)
    .where(
      inArray(
        composeChildEnv.serviceResourceId,
        children.map((child) => child.resourceId),
      ),
    );
  const out = new Map<ResourceId, Env>();
  for (const row of rows) {
    const json = await decryptEnvValue(row.fileEnv);
    const env = Result.try(() => envSchema.parse(JSON.parse(json)));
    if (env.isOk()) out.set(row.serviceResourceId, env.value);
  }
  return out;
}

/**
 * For a child from before this was recorded: what the file gave it when it was
 * created, from the deployment that did. Today's variables fill it in, so a
 * variable changed since makes its value look touched, and it is left alone.
 */
async function envAtCreation(
  input: EnvFollowInput,
  child: Child,
  children: readonly Child[],
): Promise<Env | null> {
  const [created] = await db
    .select({ snapshot: deployment.snapshot })
    .from(deployment)
    .where(
      and(
        eq(deployment.resourceId, input.stackResourceId),
        lte(deployment.createdAt, child.createdAt),
      ),
    )
    .orderBy(desc(deployment.createdAt))
    .limit(1);
  const content = z.object({ compose: z.string() }).safeParse(created?.snapshot);
  if (!content.success) return null;
  const parsed = parseCompose(content.data.compose);
  if (parsed.isErr()) return null;
  return fileEnvs(parsed.value, input.projectVars, children).get(child.composeService) ?? null;
}

async function planChildren(input: EnvFollowInput, only?: ReadonlySet<ResourceId>) {
  const children = await childrenOf(input.stackResourceId);
  const files = fileEnvs(input.parsed, input.projectVars, children);
  const recorded = await recordedEnv(children);
  const plans: ChildPlan[] = [];
  for (const child of children) {
    const file = files.get(child.composeService);
    if (!file || (only && !only.has(child.resourceId))) continue;
    const base = recorded.get(child.resourceId) ?? (await envAtCreation(input, child, children));
    const rows = await listServiceEnvVars(child.resourceId);
    plans.push({ child, file, ...planEnvFollow({ file, base, rows }) });
  }
  return plans;
}

const keptMessage = ({ child, kept }: ChildPlan): string =>
  `${child.composeService} keeps its own ${kept.join(", ")}: changed on the service, so the ` +
  "compose file does not set it. To follow the file again, give it the file's value there.";

/** What a deploy of this file would leave unchanged, one line per service. */
export async function envNotFollowed(input: EnvFollowInput): Promise<string[]> {
  return (await planChildren(input)).filter((plan) => plan.kept.length > 0).map(keptMessage);
}

/** Remember what the file gives, for the next time it changes. */
async function record(resourceId: ResourceId, file: Env): Promise<void> {
  const fileEnv = await encryptEnvValue(JSON.stringify(file));
  await db
    .insert(composeChildEnv)
    .values({ serviceResourceId: resourceId, fileEnv })
    .onConflictDoUpdate({ target: composeChildEnv.serviceResourceId, set: { fileEnv } });
}

async function applyPlan(plan: ChildPlan): Promise<void> {
  const { resourceId } = plan.child;
  for (const { key, value } of plan.set) {
    // The flag only ever gets stricter: an operator may have marked it.
    const isSecret = isSecretKey(key) ? true : undefined;
    await upsertServiceEnvVar({ serviceResourceId: resourceId, key, value, isSecret });
  }
  for (const key of plan.remove) await deleteServiceEnvVar({ serviceResourceId: resourceId, key });
}

/**
 * Bring the children's variables in line with the file, once every row exists
 * and before anything rolls. A child created just now already has them; only
 * what it was given is recorded.
 */
export async function followFileEnv(
  input: EnvFollowInput & {
    created: ReadonlySet<ResourceId>;
    project: { projectId: ProjectId; organizationId: OrganizationId };
    stackName: string;
    /** Children the manifest has variables for: a mirror to keep right. */
    inManifest: (composeService: string) => boolean;
  },
  progress: (line: string) => void,
): Promise<void> {
  for (const plan of await planChildren(input)) {
    const { composeService, resourceId } = plan.child;
    if (!input.created.has(resourceId)) {
      await applyPlan(plan);
      const changed = [...plan.set.map((v) => v.key), ...plan.remove.map((key) => `-${key}`)];
      if (changed.length > 0) {
        progress(`Service ${composeService}: variables from the file: ${changed.join(", ")}`);
        if (input.inManifest(composeService)) await mirror(input, plan.child);
      }
      if (plan.kept.length > 0) progress(keptMessage(plan));
    }
    await record(resourceId, plan.file);
  }
}

/** Best effort, like every manifest back-sync. */
async function mirror(
  input: { project: { projectId: ProjectId; organizationId: OrganizationId }; stackName: string },
  child: Child,
): Promise<void> {
  await Result.tryPromise(async () => {
    const rows = await listServiceEnvVars(child.resourceId);
    await syncManifestServiceEnv(
      input.project,
      { kind: "stackChild", stackName: input.stackName, composeService: child.composeService },
      Object.fromEntries(rows.map((row) => [row.key, row.value])),
      rows.filter((row) => row.isSecret).map((row) => row.key),
    );
  });
}
