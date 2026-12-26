/**
 * Custom-certificate installation for the Caddy edge.
 *
 * Operator-uploaded certs live in the DB (chain in the clear, key AES-GCM
 * encrypted: see packages/db/src/schema/certificates.ts). Caddy can only
 * serve them from FILES, so on every reconcile we materialize each servable
 * cert under the host dir that is bind-mounted into the edge container at
 * `/etc/caddy` (`${OTTERDEPLOY_DATA_DIR}/platform/caddy` in
 * docker-compose.prod.yml):
 *
 *     host:      ${DATA_ROOT}/platform/caddy/certs/<certId>/{cert.pem,key.pem}
 *     container: /etc/caddy/certs/<certId>/{cert.pem,key.pem}
 *
 * and the builder emits `tls <cert> <key>` (container paths) on every enabled
 * http route the cert covers. Re-writing on every reconcile makes the files
 * self-healing after a data-dir wipe.
 *
 * HONESTY RULE: a cert that could not be written to disk is excluded from
 * emission (its row is flipped to installState="error" with the reason), so a
 * broken cert can never fail the global Caddy load and take other routes
 * down. Deployments whose data dir isn't shared with the edge container (or
 * isn't writable at all: bare dev) therefore surface "install failed"
 * honestly instead of pretending the cert is live. A failed write is not the
 * cert's fault, so every later reconcile tries that cert's files again and
 * puts it back to `installed` once they are written and the edge loads them:
 * a full disk that has been cleared does not need a re-upload.
 */

import type { CustomCertificateId, OrganizationId, ProjectId } from "@otterdeploy/shared/id";
import type { RequestLogger } from "evlog";

import { db } from "@otterdeploy/db";
import { customCertificate } from "@otterdeploy/db/schema/certificates";
import { project } from "@otterdeploy/db/schema/project";
import { idSchema } from "@otterdeploy/shared/id";
import { caddyDir } from "@otterdeploy/shared/paths";
import { Result } from "better-result";
import { and, eq, inArray, like, ne } from "drizzle-orm";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { ProxyRouteInput } from "./builder";

import { removeGuardedDir } from "../lib/data-dir";
import { asStepLogger } from "../lib/logger";
import { certCoversDomain } from "../lib/x509";

/** Host-side dir the cert files are written to (inside the data folder's
 *  `platform/caddy` subtree: the edge container's `/etc/caddy` mount). */
const caddyCertsHostDir = (): string => `${caddyDir()}/certs`;

/** Where the same dir appears INSIDE the edge container (`/etc/caddy` mount).
 *  These are the paths the emitted `tls` directives must reference. */
const CADDY_CERTS_CONTAINER_DIR = "/etc/caddy/certs";

/** A custom cert that may be emitted into the Caddyfile. Paths are the
 *  container-side paths (what Caddy reads). */
export interface ServableCustomCert {
  id: CustomCertificateId;
  organizationId: OrganizationId;
  hostname: string;
  subjectCN: string | null;
  sans: string[];
  certPath: string;
  keyPath: string;
}

interface ServableRow {
  id: CustomCertificateId;
  /** Plain string off the select: branded via idSchema.organization.parse in
   *  toServable (the schema column carries no $type brand). */
  organizationId: string;
  hostname: string;
  subject: string | null;
  sans: string[];
  certPem: string;
  keyCiphertext: string;
  createdAt: Date;
}

function toServable(
  row: Pick<ServableRow, "id" | "organizationId" | "hostname" | "subject" | "sans">,
): ServableCustomCert {
  return {
    id: row.id,
    organizationId: idSchema.organization.parse(row.organizationId),
    hostname: row.hostname,
    // subject column stores the one-line DN ("CN=x, O=y"): extract the CN.
    subjectCN: row.subject?.match(/(?:^|, )CN=([^,]+)/)?.[1] ?? null,
    sans: row.sans,
    certPath: `${CADDY_CERTS_CONTAINER_DIR}/${row.id}/cert.pem`,
    keyPath: `${CADDY_CERTS_CONTAINER_DIR}/${row.id}/key.pem`,
  };
}

/** The `installError` prefix {@link materializeCustomCerts} writes when a
 *  cert's files could not be written. A disk that was full or read-only for a
 *  moment is not the cert's fault, so these rows are retried by every later
 *  reconcile; a cert the edge itself rejected is not. */
const CERT_FILES_UNWRITABLE = "could not write certificate files for the edge";

const selectServable = {
  id: customCertificate.id,
  organizationId: customCertificate.organizationId,
  hostname: customCertificate.hostname,
  subject: customCertificate.subject,
  sans: customCertificate.sans,
  certPem: customCertificate.certPem,
  keyCiphertext: customCertificate.keyCiphertext,
  createdAt: customCertificate.createdAt,
};

/** Certs failed only because their files could not be written: worth
 *  another write (see {@link CERT_FILES_UNWRITABLE}). */
async function listRetryableRows(): Promise<ServableRow[]> {
  return db
    .select(selectServable)
    .from(customCertificate)
    .where(
      and(
        eq(customCertificate.installState, "error"),
        like(customCertificate.installError, `${CERT_FILES_UNWRITABLE}%`),
      ),
    )
    .orderBy(customCertificate.createdAt);
}

async function listServableRows(): Promise<ServableRow[]> {
  return db
    .select({
      id: customCertificate.id,
      organizationId: customCertificate.organizationId,
      hostname: customCertificate.hostname,
      subject: customCertificate.subject,
      sans: customCertificate.sans,
      certPem: customCertificate.certPem,
      keyCiphertext: customCertificate.keyCiphertext,
      createdAt: customCertificate.createdAt,
    })
    .from(customCertificate)
    .where(ne(customCertificate.installState, "error"))
    .orderBy(customCertificate.createdAt);
}

/**
 * DB-only view of the servable certs (no file writes): used by the read-only
 * per-project Caddyfile render so it shows the same `tls` lines reconcile
 * emits, without touching disk on every page view.
 */
export async function listServableCustomCerts(): Promise<ServableCustomCert[]> {
  const rows = await listServableRows();
  return rows.map(toServable);
}

/**
 * Write every servable cert's files for the edge container and return the set
 * that is actually on disk. Rows whose files could not be written are flipped
 * to installState="error" (with the reason) and EXCLUDED, so the emitted
 * Caddyfile never references a file Caddy can't read. Called from
 * `reconcile()`; the certificates router reads back the row state afterwards
 * to report an honest install outcome.
 */
export async function materializeCustomCerts(rlog?: RequestLogger): Promise<MaterializedCerts> {
  const log = asStepLogger(rlog);
  const [current, retryable] = await Promise.all([listServableRows(), listRetryableRows()]);
  const retrying = new Set<string>(retryable.map((r) => r.id));
  const rows = [...current, ...retryable].sort(
    (a, b) => a.createdAt.getTime() - b.createdAt.getTime(),
  );
  if (rows.length === 0) return { servable: [], recovered: [] };

  // Lazy import: decryptForDomain pulls the env boundary; keep this module
  // cheap to import for the pure matching helpers below.
  const { decryptForDomain } = await import("../lib/crypto");

  const servable: ServableCustomCert[] = [];
  const recovered: CustomCertificateId[] = [];
  for (const row of rows) {
    const written = await Result.tryPromise({
      try: async () => {
        const key = await decryptForDomain(row.keyCiphertext, "certs");
        const dir = join(caddyCertsHostDir(), row.id);
        await mkdir(dir, { recursive: true, mode: 0o700 });
        await writeFile(join(dir, "cert.pem"), row.certPem, { mode: 0o600 });
        await writeFile(join(dir, "key.pem"), key, { mode: 0o600 });
      },
      catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
    });
    if (written.isOk()) {
      servable.push(toServable(row));
      if (retrying.has(row.id)) recovered.push(row.id);
      continue;
    }
    const reason = written.error;
    log.warn({
      caddy: { step: "materialize-cert", status: "failed", certId: row.id, detail: reason },
    });
    // Already recorded on an earlier pass: leave the row (and its updatedAt)
    // alone rather than rewriting it on every reconcile while the disk is bad.
    if (retrying.has(row.id)) continue;
    await db
      .update(customCertificate)
      .set({
        installState: "error",
        installError: `${CERT_FILES_UNWRITABLE}: ${reason}`,
        updatedAt: new Date(),
      })
      .where(eq(customCertificate.id, row.id));
  }
  return { servable, recovered };
}

/** What {@link materializeCustomCerts} wrote: the certs on disk now, and which
 *  of them were `error` rows whose files could be written this time. */
export interface MaterializedCerts {
  servable: ServableCustomCert[];
  recovered: CustomCertificateId[];
}

/**
 * Settle the certs a reconcile's {@link materializeCustomCerts} recovered,
 * once the edge loaded the config that carries them: `installed` again, with
 * the old file-write error cleared. Only rows still in that error are touched,
 * so an upload or replace that ran meanwhile keeps its own state.
 */
export async function markRecoveredCertsInstalled(ids: CustomCertificateId[]): Promise<void> {
  if (ids.length === 0) return;
  await db
    .update(customCertificate)
    .set({ installState: "installed", installError: null, updatedAt: new Date() })
    .where(
      and(
        inArray(customCertificate.id, ids),
        eq(customCertificate.installState, "error"),
        like(customCertificate.installError, `${CERT_FILES_UNWRITABLE}%`),
      ),
    );
}

/** Remove a deleted cert's files. Guarded to inside DATA_ROOT and to a path
 *  ending in the cert id by {@link removeGuardedDir}; best-effort. */
export async function removeCustomCertFiles(id: CustomCertificateId): Promise<void> {
  await removeGuardedDir(join(caddyCertsHostDir(), id), id);
}

/** projectId → organizationId for the given projects (custom certs are
 *  org-scoped; a cert must never be served on another org's domain). */
export async function mapProjectOrganizations(
  projectIds: ProjectId[],
): Promise<Map<string, OrganizationId>> {
  if (projectIds.length === 0) return new Map();
  const rows = await db
    .select({ id: project.id, organizationId: project.organizationId })
    .from(project)
    .where(inArray(project.id, projectIds));
  return new Map<string, OrganizationId>(
    rows.map((r) => [r.id, idSchema.organization.parse(r.organizationId)]),
  );
}

/**
 * Pure: pick the cert to serve for `domain` (or null). Exact `hostname` match
 * wins over a SAN/wildcard cover; ties resolve to the earliest row (the input
 * list is createdAt-ordered).
 */
export function matchCustomCert(
  certs: ServableCustomCert[],
  domain: string,
  organizationId: string | undefined,
): ServableCustomCert | null {
  if (!organizationId) return null;
  const target = domain.trim().toLowerCase();
  let covering: ServableCustomCert | null = null;
  for (const cert of certs) {
    if (cert.organizationId !== organizationId) continue;
    if (cert.hostname.toLowerCase() === target) return cert;
    if (
      covering === null &&
      certCoversDomain({ subjectCN: cert.subjectCN, sans: cert.sans }, target)
    ) {
      covering = cert;
    }
  }
  return covering;
}

export type CertSource = "acme" | "internal" | "custom";

/** The certificate a route is served with. An uploaded certificate wins: the
 *  builder emits its `tls <cert> <key>` whatever `usesAcme` says. */
export function routeCertSource(
  route: { domain: string; usesAcme: boolean },
  customCertHosts: ReadonlySet<string>,
): CertSource {
  if (customCertHosts.has(route.domain.toLowerCase())) return "custom";
  return route.usesAcme ? "acme" : "internal";
}

/**
 * Which of `domains` the edge serves with one of `organizationId`'s uploaded
 * certificates: the same match {@link applyCustomCertsToRoutes} makes when
 * reconcile emits `tls <cert> <key>`, read from the DB without touching disk.
 *
 * Such a route keeps `uses_acme = false` (an uploaded chain is not ACME), so
 * the flag alone reads it as self-signed. Anything that labels a host's
 * certificate asks this first.
 */
export async function loadCustomCertHosts(
  organizationId: string,
  domains: readonly string[],
): Promise<ReadonlySet<string>> {
  if (domains.length === 0) return new Set();
  const certs = (await listServableCustomCerts()).filter(
    (c) => c.organizationId === organizationId,
  );
  const hosts = new Set<string>();
  if (certs.length === 0) return hosts;
  for (const domain of domains) {
    if (matchCustomCert(certs, domain, organizationId)) hosts.add(domain.trim().toLowerCase());
  }
  return hosts;
}

/**
 * Pure: attach `customCert` (container cert/key paths) to every http route a
 * servable cert covers, scoped to the cert's organization. Returns new route
 * objects; untouched routes pass through as-is.
 */
export function applyCustomCertsToRoutes(
  routes: ProxyRouteInput[],
  certs: ServableCustomCert[],
  projectOrg: Map<string, string>,
): ProxyRouteInput[] {
  if (certs.length === 0) return routes;
  return routes.map((route) => {
    if (route.type !== "http") return route;
    const match = matchCustomCert(certs, route.domain, projectOrg.get(route.projectId));
    if (!match) return route;
    return { ...route, customCert: { certPath: match.certPath, keyPath: match.keyPath } };
  });
}
