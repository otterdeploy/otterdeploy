/**
 * Does the organization's GitHub App really read its private images?
 *
 * Asked of ghcr.io, for images the organization already runs, because neither
 * the App's permissions nor an accepted login answers it (see image-probe.ts).
 * Only a private image proves anything: a public one is readable by everyone,
 * so each is first tried without a login.
 */
import type { OrganizationId } from "@otterdeploy/shared/id";

import { db } from "@otterdeploy/db";
import { project, resource, serviceResource } from "@otterdeploy/db/schema";
import { Temporal } from "@otterdeploy/shared/temporal";
import { and, desc, eq, like } from "drizzle-orm";

import { deriveGhcrCredential } from "../../git/ghcr-auth";
import { GHCR_HOST, type GhcrProof } from "../../git/ghcr-policy";
import { probeImage } from "./image-probe";

interface GhcrAccess {
  result: GhcrProof;
  /** The private image it was tried on. */
  image: string | null;
}

export const UNTESTED_GHCR_ACCESS: GhcrAccess = { result: "untested", image: null };

/** Enough to find a private one among an organization's newest services. */
const MAX_IMAGES = 5;
/** The page that shows this may be opened repeatedly; ghcr.io need not be. */
const REMEMBER_MS = 5 * 60_000;
const remembered = new Map<OrganizationId, { access: GhcrAccess; until: number }>();

async function recentGhcrImages(organizationId: OrganizationId): Promise<string[]> {
  const rows = await db
    .select({ image: serviceResource.image })
    .from(serviceResource)
    .innerJoin(resource, eq(resource.id, serviceResource.resourceId))
    .innerJoin(project, eq(project.id, resource.projectId))
    .where(
      and(
        eq(project.organizationId, organizationId),
        like(serviceResource.image, `${GHCR_HOST}/%`),
      ),
    )
    .orderBy(desc(serviceResource.updatedAt))
    .limit(MAX_IMAGES * 4);
  return [...new Set(rows.map((row) => row.image))].slice(0, MAX_IMAGES);
}

async function ask(organizationId: OrganizationId): Promise<GhcrAccess> {
  const images = await recentGhcrImages(organizationId);
  if (images.length === 0) return UNTESTED_GHCR_ACCESS;
  const derived = await deriveGhcrCredential(organizationId);
  if (!derived) return UNTESTED_GHCR_ACCESS;
  const { username, password } = derived;
  for (const image of images) {
    if ((await probeImage(image, null)) !== "refused") continue;
    const access = await probeImage(image, { username, password, serveraddress: GHCR_HOST });
    if (access !== "unknown") {
      return { result: access === "readable" ? "proven" : "refused", image };
    }
  }
  return UNTESTED_GHCR_ACCESS;
}

export async function proveGhcrAccess(organizationId: OrganizationId): Promise<GhcrAccess> {
  const now = Temporal.Now.instant().epochMilliseconds;
  const known = remembered.get(organizationId);
  if (known && known.until > now) return known.access;
  const access = await ask(organizationId);
  // "Untested" is not remembered: the next deployed image can settle it.
  if (access.result === "untested") remembered.delete(organizationId);
  else remembered.set(organizationId, { access, until: now + REMEMBER_MS });
  return access;
}
