/**
 * oRPC handlers for `type: compose` resources. Thin wrappers over the compose
 * service layer (parse / queries / deploy). See docs/designs/compose.md.
 */
import { projectScopedProcedure, requireInstallAdminPermission, requirePermission } from "../..";
import { recordAuditChanges } from "../../audit/changes";
import { claimAction } from "../../lib/action-claim";
import { parseCompose, readableComposeFile, summarizeCompose } from "../../stack/compose";
import { syncManifestComposeContent } from "../project/manifest";
import { getProjectInOrg } from "../project/queries";
import { enqueueComposeBuild, enqueueInlineComposeBuild } from "./build-trigger";
import { createComposeResource } from "./create";
import { deleteComposeStack } from "./delete-stack";
import { collectVarRefs, interpolate } from "./env";
import {
  type ComposeRecord,
  getComposeRecordInOrg,
  listComposeRecordsInOrg,
  setDockerSocketGrant,
  stackHostBindGrants,
  updateComposeContent,
} from "./queries";
import { startStackRedeploy } from "./redeploy-stack";
import { composeVariablesRouter } from "./router-variables";
import { listProjectEnvKeys } from "./stack-env";
import { stackWarnings } from "./stack-warnings";

function toView(rec: ComposeRecord) {
  return {
    resourceId: rec.resource.id,
    name: rec.resource.name,
    source: rec.compose.source,
    composeContent: rec.compose.composeContent,
    stackName: rec.compose.stackName,
    services: rec.compose.services,
    exposed: rec.compose.exposed,
    dockerSocketGranted: stackHostBindGrants(rec.compose).dockerSocket,
  };
}

/** The rollout is on its way; its outcome lands on the deployment row. */
const DEPLOYING = { ok: true, error: null, status: "deploying" };

/** One stack, with every file it is made of. */
function toDetail(rec: ComposeRecord) {
  return {
    ...toView(rec),
    composePath: rec.compose.composePath,
    files: rec.compose.files.map(({ path, content }) => ({ path, content })),
  };
}

export const composeRouter = {
  ...composeVariablesRouter,

  // Stateless preview for the wizard: validate + summarize a pasted file.
  parse: projectScopedProcedure.compose.parse.handler(async ({ input, context }) => {
    const parsed = parseCompose(input.content);
    if (parsed.isErr()) {
      return {
        valid: false,
        error: parsed.error.message,
        errorLine: parsed.error.line ?? null,
        errorColumn: parsed.error.column ?? null,
        name: null,
        vars: [],
        services: [],
        warnings: [],
      };
    }
    // Only the caller's own project answers which names it already uses: a
    // foreign project id reads as a project with no variables.
    const project = await getProjectInOrg({
      projectId: input.projectId,
      organizationId: context.activeOrganizationId,
    });
    const projectKeys = project?.environmentId
      ? await listProjectEnvKeys({
          projectId: input.projectId,
          environmentId: project.environmentId,
        })
      : new Set<string>();
    return {
      valid: true,
      error: null,
      errorLine: null,
      errorColumn: null,
      // Compose `name:`, else the first service: a sensible stack-name default.
      name: parsed.value.name ?? parsed.value.services[0]?.name ?? null,
      // `${VAR}` refs the file uses, the wizard prompts the user to fill these.
      // `inProject` lets it say which names the project already uses: the new
      // stack keeps its own value and leaves the project's alone.
      vars: collectVarRefs(parsed.value)
        .filter((ref) => !ref.bare)
        .map((ref) => ({
          name: ref.name,
          default: ref.default,
          inProject: projectKeys.has(ref.name),
        })),
      // Resolve `${VAR:-default}` in the image so the preview shows the real
      // ref (project vars aren't loaded here, so only defaults apply).
      services: summarizeCompose(parsed.value).map((s) => ({
        ...s,
        image: s.image ? interpolate(s.image, {}) : null,
      })),
      warnings: parsed.value.warnings,
    };
  }),

  list: projectScopedProcedure.compose.list.handler(async ({ input, context }) => {
    const rows = await listComposeRecordsInOrg(context.activeOrganizationId, input.projectId);
    return rows.map(toView);
  }),

  get: projectScopedProcedure.compose.get.handler(async ({ input, context, errors }) => {
    const rec = await getComposeRecordInOrg(context.activeOrganizationId, input);
    if (!rec) throw errors.NOT_FOUND();
    return toDetail(rec);
  }),

  // A compose stack is a group of services, so it rides the `service`
  // permissions (members create/redeploy, only admins/owners delete).
  create: requirePermission({ service: ["create"] }).compose.create.handler(
    async ({ input, context, errors }) => {
      const result = await createComposeResource({
        input,
        organizationId: context.activeOrganizationId,
        log: context.log,
      });
      if (result.isErr()) {
        const failure = result.error;
        if (failure.reason === "not_found") throw errors.NOT_FOUND();
        if (failure.reason === "conflict") throw errors.CONFLICT();
        throw errors.INVALID_INPUT({ message: failure.message });
      }
      return result.value;
    },
  ),

  redeploy: requirePermission({ service: ["deploy"] }).compose.redeploy.handler(
    async ({ input, context, errors }) => {
      const rec = await getComposeRecordInOrg(context.activeOrganizationId, input);
      if (!rec) throw errors.NOT_FOUND();
      const claim = await claimAction("compose-redeploy", input.resourceId, input.actionId);
      if (claim.repeated) return DEPLOYING;

      // Git-sourced stacks always redeploy through the build worker: it
      // re-clones at the branch head, rebuilds any `build:` services, and
      // refetches the compose file before deploying. A direct `deployCompose`
      // would redeploy stale persisted content, or, for a stack whose first
      // build never finished, throw on absent content.
      if (rec.compose.source === "git") {
        if (!rec.compose.gitRepoUrl || !rec.compose.gitRef) {
          return {
            ok: false,
            error: "Git stack is missing its repo URL or ref",
            status: "failed",
          };
        }
        const enq = await enqueueComposeBuild({
          organizationId: context.activeOrganizationId,
          projectId: input.projectId,
          resourceId: input.resourceId,
          gitRepoUrl: rec.compose.gitRepoUrl,
          gitRef: rec.compose.gitRef,
          // The row's binding (if picked) → authenticated SHA + private clone.
          gitRepoId: rec.compose.gitRepoId,
          reason: "redeploy",
        });
        return enq.isOk()
          ? { ok: true, error: null, status: "building" }
          : { ok: false, error: enq.error, status: "failed" };
      }

      // Inline stacks with `build:` services also redeploy through the builder
      // (rebuild each context from the materialized file tree); image-only
      // inline stacks keep the direct path.
      if (rec.compose.services.some((s) => s.hasBuild) && rec.compose.composeContent) {
        const enq = await enqueueInlineComposeBuild({
          projectId: input.projectId,
          resourceId: input.resourceId,
          composeContent: rec.compose.composeContent,
          reason: "redeploy",
        });
        return enq.isOk()
          ? { ok: true, error: null, status: "building" }
          : { ok: false, error: enq.error, status: "failed" };
      }

      const started = await startStackRedeploy(input, context.log);
      if (started.isOk()) return { ...DEPLOYING, warnings: started.value.warnings };
      await claim.release();
      return { ok: false, error: started.error.message, status: "failed" };
    },
  ),

  // Replace the stored compose YAML of an inline stack (re-parses + re-syncs
  // the manifest). Takes effect on the next redeploy.
  updateContent: requirePermission({ service: ["update"] }).compose.updateContent.handler(
    async ({ input, context, errors }) => {
      const rec = await getComposeRecordInOrg(context.activeOrganizationId, input);
      if (!rec) throw errors.NOT_FOUND();
      // A git stack's compose file lives in its repo. Editing it here would
      // drift from the source of truth and be overwritten on the next build.
      if (rec.compose.source !== "inline") {
        throw errors.INVALID_INPUT({
          message: "This stack is built from a repo, edit its compose file there, not here.",
        });
      }
      const composeContent = readableComposeFile(input.composeContent);
      const parsed = parseCompose(composeContent);
      if (parsed.isErr()) {
        throw errors.INVALID_INPUT({ message: parsed.error.message });
      }
      const services = summarizeCompose(parsed.value);
      const edited = new Map(input.files?.map((f) => [f.path, f.content]));
      const known = new Set(rec.compose.files.map((f) => f.path));
      const unknown = [...edited.keys()].find((path) => !known.has(path));
      if (unknown !== undefined) {
        throw errors.INVALID_INPUT({ message: `This stack has no file "${unknown}".` });
      }

      // Multi-file stack: the compose file is one entry in `files`, mirrored by
      // `composeContent`. Keep both in sync so the materialized tree the deploy
      // writes matches what we parsed. Single-file stacks carry no `files`.
      const composePath = rec.compose.composePath;
      const files =
        rec.compose.files.length > 0
          ? rec.compose.files.map((f) => ({
              ...f,
              content: f.path === composePath ? composeContent : (edited.get(f.path) ?? f.content),
            }))
          : undefined;

      await updateComposeContent({
        resourceId: input.resourceId,
        composeContent,
        services,
        files,
      });
      // Keep the desired manifest in lockstep. Otherwise a later manifest
      // apply / DR restore re-materializes the OLD YAML and reverts the edit.
      await syncManifestComposeContent(
        { projectId: input.projectId, organizationId: context.activeOrganizationId },
        rec.resource.name,
        composeContent,
        files,
      );
      const updated = (await getComposeRecordInOrg(context.activeOrganizationId, input)) ?? rec;
      return { ...toDetail(updated), warnings: stackWarnings(parsed.value, updated.compose) };
    },
  ),

  delete: requirePermission({ service: ["delete"] }).compose.delete.handler(
    async ({ input, context, errors }) => {
      const rec = await getComposeRecordInOrg(context.activeOrganizationId, input);
      if (!rec) throw errors.NOT_FOUND();
      await deleteComposeStack(
        rec,
        {
          projectId: input.projectId,
          organizationId: context.activeOrganizationId,
          keepVolumes: input.keepVolumes ?? false,
        },
        context.log,
      );
      return { ok: true };
    },
  ),

  // Install admin AND the org's service:update. Install-admin status alone is
  // not enough to touch a project (requireInstallAdminPermission), and no org
  // role, owner included, can grant host root. Audited by the
  // procedure trail; the diff names the grant that changed.
  setDockerSocketGrant: requireInstallAdminPermission({
    service: ["update"],
  }).compose.setDockerSocketGrant.handler(async ({ input, context, errors }) => {
    const rec = await getComposeRecordInOrg(context.activeOrganizationId, input);
    if (!rec) throw errors.NOT_FOUND();
    // The install-admin gate already refused API keys and anonymous callers,
    // so this is the session user who made the decision.
    await setDockerSocketGrant({
      resourceId: input.resourceId,
      granted: input.granted,
      userId: context.session?.user.id ?? null,
    });
    recordAuditChanges(context, {
      before: { dockerSocketGranted: stackHostBindGrants(rec.compose).dockerSocket },
      after: { dockerSocketGranted: input.granted },
    });
    const updated = (await getComposeRecordInOrg(context.activeOrganizationId, input)) ?? rec;
    return toView(updated);
  }),
};
