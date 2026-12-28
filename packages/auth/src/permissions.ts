/**
 * Organization access control (RBAC).
 *
 * Built on better-auth's access-control primitives so role resolution and
 * permission checks go through `auth.api.hasPermission`, no hand-rolled
 * `member`-table lookups scattered across handlers. Statements below extend
 * better-auth's org defaults (organization/member/invitation/team/ac) with
 * otterdeploy's own resources.
 *
 * Roles:
 *   - owner  : full control, including deleting the org
 *   - admin  : manage everything except deleting the org
 *   - member : full mutation of the app + infra resource surface (create/update/
 *              delete/deploy projects, services, databases, environments,
 *              servers, registries, routes): RBAC-governed so it can be
 *              tightened with a custom role, but NO org/member administration
 *              and no data-plane writes (database `write`) or key minting.
 *              Members configure monitoring (checks, incidents, maintenance,
 *              status-page drafts) but never publish a page or see who
 *              subscribed to one.
 */
import { createAccessControl } from "better-auth/plugins/access";
import {
  adminAc as orgAdminAc,
  memberAc as orgMemberAc,
  ownerAc as orgOwnerAc,
  defaultStatements,
} from "better-auth/plugins/organization/access";

export const statements = {
  // better-auth org defaults (organization/member/invitation/team/ac).
  ...defaultStatements,

  // otterdeploy resources.
  project: ["create", "read", "update", "delete"],
  service: ["create", "read", "update", "delete", "deploy"],
  // Say that a branch of a connected repository was pushed, which deploys the
  // services that follow it. Split from `service:deploy` so a CI job can hold
  // it alone: an API key with only this can call nothing else at all
  // (packages/api/src/authz/push-report-key.ts).
  push: ["report"],
  // `query` = run read-only SQL / browse rows; `write` = mutate data (inline
  // edit, insert, delete, DML) through the data viewer. Split so members can
  // read the live database without being able to change it.
  database: ["create", "read", "update", "delete", "query", "write"],
  backup: ["create", "read", "update", "delete", "run", "restore"],
  route: ["create", "read", "update", "delete"],
  // `env` covers both environments (the entity, create/delete) and their
  // variables (read/update). Members manage env + vars; only admins/owners
  // delete a whole environment.
  env: ["create", "read", "update", "delete"],
  server: ["create", "read", "update", "delete"],
  // Org-scoped container registries (image push/pull creds). Infra-level, like
  // servers: members read (to bind a service), admins/owners manage.
  registry: ["create", "read", "update", "delete"],
  firewall: ["read", "update"],
  notificationChannel: ["create", "read", "update", "delete", "test"],
  // Org-scoped API keys. The better-auth apiKey plugin resolves these same
  // actions against this AC on every create/read/update/delete (org owners pass
  // automatically via `allowCreatorAllPermissions`); the apiKeys oRPC create
  // procedure gates on `create` too.
  apiKey: ["create", "read", "update", "delete"],
  // Org-scoped SSH keys (Git deploy keys + node management). Generated/imported
  // via the sshKeys oRPC router; gated on these actions there.
  sshKey: ["create", "read", "update", "delete"],
  // TLS certificates at the edge: custom cert upload/replace/delete + the
  // trusted-CA inventory (certificates oRPC router). Private keys are
  // secret-bearing infra material, so mutation stays admin/owner like sshKey.
  certificate: ["create", "read", "update", "delete"],
  // Private networking: the org's connected VPN account (NetBird/Tailscale).
  // The stored credential grants API control of the org's ENTIRE mesh (mint
  // keys, write access policy, delete peers), so connect/disconnect stays
  // admin/owner like sshKey and certificate. `read` is what the service
  // exposure UI needs to know a mesh exists at all.
  // Design: docs/designs/vpn-mesh.md
  mesh: ["create", "read", "update", "delete"],
  // External secret managers (HashiCorp Vault / Infisical / Doppler). The
  // stored credential can read every secret the org points at otterdeploy,
  // so mutation stays admin/owner like sshKey/certificate/mesh. `read` lets
  // members see which providers exist (the reference picker needs the names).
  vaultProvider: ["create", "read", "update", "delete"],
  // Interactive container shells are a distinct high-risk capability. Do not
  // infer shell access from the ability to deploy or update a service.
  terminal: ["open"],
  // Monitoring control plane: checks,
  // incidents, maintenance windows and status-page DRAFTS (name, components,
  // domains). Operational work, so members hold both actions.
  monitoring: ["read", "update"],
  // The two status-page actions with an audience outside the organization.
  // `publish` puts a page (and every incident it carries) on the public
  // internet; `subscribers` reads and edits the people who gave the page their
  // email address. Both are admin/owner only, and because every API key is
  // capped at the member role (authz/api-key-scope.ts) no key can hold them.
  statusPage: ["publish", "subscribers"],
  // Kept in the statement catalog while platform endpoints migrate to the
  // dedicated installation-principal middleware. No organization role grants
  // these actions: organization ownership must never imply host authority.
  platform: ["read", "update"],
} as const;

export const ac = createAccessControl(statements);

/** Full app + infra resource mutation (the pre-RBAC default, members could do
 *  all of this before it was enforced). Excludes org/member administration,
 *  data-plane writes (`database:write`), and key minting. Tighten via a custom
 *  role if you want a more restricted member. */
export const member = ac.newRole({
  ...orgMemberAc.statements,
  project: ["create", "read", "update", "delete"],
  service: ["create", "read", "update", "delete", "deploy"],
  push: ["report"],
  // `query` = read-only browse; `write` (data-plane mutation) stays admin/owner.
  database: ["create", "read", "update", "delete", "query"],
  backup: ["create", "read", "run", "restore"],
  route: ["create", "read", "update", "delete"],
  env: ["create", "read", "update", "delete"],
  server: ["create", "read", "update", "delete"],
  registry: ["create", "read", "update", "delete"],
  firewall: ["read"],
  notificationChannel: ["create", "read", "update", "test"],
  // Members can see the workspace's keys but not mint or revoke them.
  apiKey: ["read"],
  // SSH keys: same posture: read-only for members.
  sshKey: ["read"],
  // Certificates: members can inspect the inventory, not touch key material.
  certificate: ["read"],
  // Private networking: members can see that a mesh is connected (so the
  // service exposure control renders) but can't connect/disconnect it.
  mesh: ["read"],
  // Secret providers: members see the names (reference picker), never the
  // credentials, and can't add/remove providers.
  vaultProvider: ["read"],
  terminal: ["open"],
  // Configure monitoring; publishing and the subscriber list stay admin/owner.
  monitoring: ["read", "update"],
});

/** Everything except deleting the org. */
export const admin = ac.newRole({
  ...orgAdminAc.statements,
  project: ["create", "read", "update", "delete"],
  service: ["create", "read", "update", "delete", "deploy"],
  push: ["report"],
  database: ["create", "read", "update", "delete", "query", "write"],
  backup: ["create", "read", "update", "delete", "run", "restore"],
  route: ["create", "read", "update", "delete"],
  env: ["create", "read", "update", "delete"],
  server: ["create", "read", "update", "delete"],
  registry: ["create", "read", "update", "delete"],
  firewall: ["read", "update"],
  notificationChannel: ["create", "read", "update", "delete", "test"],
  apiKey: ["create", "read", "update", "delete"],
  sshKey: ["create", "read", "update", "delete"],
  certificate: ["create", "read", "update", "delete"],
  mesh: ["create", "read", "update", "delete"],
  vaultProvider: ["create", "read", "update", "delete"],
  terminal: ["open"],
  monitoring: ["read", "update"],
  statusPage: ["publish", "subscribers"],
});

/** Full control. */
export const owner = ac.newRole({
  ...orgOwnerAc.statements,
  project: ["create", "read", "update", "delete"],
  service: ["create", "read", "update", "delete", "deploy"],
  push: ["report"],
  database: ["create", "read", "update", "delete", "query", "write"],
  backup: ["create", "read", "update", "delete", "run", "restore"],
  route: ["create", "read", "update", "delete"],
  env: ["create", "read", "update", "delete"],
  server: ["create", "read", "update", "delete"],
  registry: ["create", "read", "update", "delete"],
  firewall: ["read", "update"],
  notificationChannel: ["create", "read", "update", "delete", "test"],
  apiKey: ["create", "read", "update", "delete"],
  sshKey: ["create", "read", "update", "delete"],
  certificate: ["create", "read", "update", "delete"],
  mesh: ["create", "read", "update", "delete"],
  vaultProvider: ["create", "read", "update", "delete"],
  terminal: ["open"],
  monitoring: ["read", "update"],
  statusPage: ["publish", "subscribers"],
});

export const roles = { member, admin, owner };

/** A single `{ resource: actions[] }` permission check. */
export type PermissionCheck = {
  [K in keyof typeof statements]?: Array<(typeof statements)[K][number]>;
};
