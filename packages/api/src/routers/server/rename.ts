import type { ProjectId, ServerId } from "@otterdeploy/shared/id";
/**
 * Rename a server. Nothing moves: every placement holds the server's id.
 *
 * The name is used in two more places. Manifests name the machine a resource
 * runs on, so the stored ones and the record of what was applied change in the
 * same transaction; otherwise the next apply would ask for a server that no
 * longer exists. And a server without a known OS hostname is matched to its
 * swarm node by name, so the old name is kept as its hostname.
 */
import type { JsonObject } from "@otterdeploy/shared/json";

import { db } from "@otterdeploy/db";
import { environment, project } from "@otterdeploy/db/schema/project";
import { server } from "@otterdeploy/db/schema/server";
import { Result, TaggedError } from "better-result";
import { eq, sql } from "drizzle-orm";

import type { OrgRef } from "./handlers";
import type { ServerRecord } from "./queries";

import { renameServerIn } from "../project/manifest-rename-server";
import { publishManifestChanged, publishOrgEvent } from "../project/project-event-bus";
import { ServerNotFoundError } from "./errors";

class ServerNameTakenError extends TaggedError("ServerNameTakenError")<{
  message: string;
}>() {
  constructor(name: string) {
    super({ message: `"${name}" is already the name or hostname of another server` });
  }
}

export interface RenamedServer {
  server: ServerRecord;
  /** Slugs of the projects whose manifest named the server. */
  projects: string[];
}

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

const renamedOrNull = (doc: JsonObject | null, from: string, to: string) =>
  doc && renameServerIn(doc, from, to);

/** The stored and the applied manifest of every project, and what each
 *  environment last applied. Returns the projects that changed. */
async function renameInManifests(
  tx: Transaction,
  organizationId: string,
  from: string,
  to: string,
): Promise<Array<{ id: ProjectId; slug: string }>> {
  const projects = await tx
    .select({
      id: project.id,
      slug: project.slug,
      manifest: project.manifest,
      applied: project.lastAppliedManifest,
    })
    .from(project)
    .where(eq(project.organizationId, organizationId))
    .for("update");
  const changed = new Map<ProjectId, string>();
  for (const row of projects) {
    const manifest = renamedOrNull(row.manifest, from, to);
    const applied = renamedOrNull(row.applied, from, to);
    const isStored = manifest !== row.manifest;
    if (isStored || applied !== row.applied) {
      changed.set(row.id, row.slug);
      await tx
        .update(project)
        .set({
          manifest,
          lastAppliedManifest: applied,
          // An open editor holds the old text: its next save has to conflict.
          ...(isStored ? { manifestVersion: sql`${project.manifestVersion} + 1` } : {}),
        })
        .where(eq(project.id, row.id));
    }
    const environments = await tx
      .select({
        id: environment.id,
        document: environment.appliedManifest,
        resolved: environment.appliedManifestResolved,
      })
      .from(environment)
      .where(eq(environment.projectId, row.id))
      .for("update");
    for (const env of environments) {
      const document = renamedOrNull(env.document, from, to);
      const resolved = renamedOrNull(env.resolved, from, to);
      if (document === env.document && resolved === env.resolved) continue;
      changed.set(row.id, row.slug);
      await tx
        .update(environment)
        .set({ appliedManifest: document, appliedManifestResolved: resolved })
        .where(eq(environment.id, env.id));
    }
  }
  return [...changed].map(([id, slug]) => ({ id, slug }));
}

export async function renameServer(
  input: { id: ServerId; name: string } & OrgRef,
): Promise<Result<RenamedServer, ServerNotFoundError | ServerNameTakenError>> {
  const to = input.name.trim();
  const renamed = await db.transaction(async (tx) => {
    // All of them, so that two renames cannot both find a name free.
    const servers = await tx
      .select()
      .from(server)
      .where(eq(server.organizationId, input.organizationId))
      .orderBy(server.id)
      .for("update");
    const current = servers.find((row) => row.id === input.id);
    if (!current) return Result.err(new ServerNotFoundError({ serverId: input.id }));
    if (current.name === to) return Result.ok({ server: current, projects: [] });
    // Its hostname as well: a node is looked up under both, and a name that is
    // another machine's hostname could lead there.
    const taken = servers.some(
      (row) => row.id !== current.id && (row.name === to || row.hostname === to),
    );
    if (taken) return Result.err(new ServerNameTakenError(to));

    const [row] = await tx
      .update(server)
      .set({ name: to, hostname: current.hostname ?? current.name })
      .where(eq(server.id, current.id))
      .returning();
    if (!row) return Result.err(new ServerNotFoundError({ serverId: input.id }));
    // Names were never unique. A manifest means the first of that name (see
    // getServerByNameInOrg), so only that one's rename concerns it.
    const meant = servers.find((other) => other.name === current.name);
    const projects =
      meant?.id === current.id
        ? await renameInManifests(tx, input.organizationId, current.name, to)
        : [];
    return Result.ok({ server: row, projects });
  });
  if (renamed.isErr()) return Result.err(renamed.error);
  const { server: row, projects } = renamed.value;
  publishOrgEvent(input.organizationId, "servers");
  for (const { id } of projects) publishManifestChanged(id);
  return Result.ok({ server: row, projects: projects.map(({ slug }) => slug).toSorted() });
}
