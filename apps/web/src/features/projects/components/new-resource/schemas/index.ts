import * as z from "zod";

import { advancedStepSchema } from "./advanced";
import { builderStepSchema } from "./builder";
import { imageStepSchema } from "./image";
import { kindStepSchema } from "./kind";
import { networkingStepSchema } from "./networking";
import { resourcesStepSchema } from "./resources";
import { reviewStepSchema } from "./review";
import { sourceStepSchema } from "./source";
import { storageStepSchema } from "./storage";
import { variablesStepSchema } from "./variables";
import { versionStepSchema } from "./version";

export const resourceFormSchema = z.discriminatedUnion("__step", [
  kindStepSchema,
  sourceStepSchema,
  builderStepSchema,
  imageStepSchema,
  versionStepSchema,
  networkingStepSchema,
  resourcesStepSchema,
  storageStepSchema,
  variablesStepSchema,
  advancedStepSchema,
  reviewStepSchema,
]);

export type ResourceFormValues = z.infer<typeof resourceFormSchema>;
export type Step = ResourceFormValues["__step"];

// Flat shape the form actually stores. The union narrows when validating,
// but the form always holds every field.
import type { Port } from "../form-fields/ports-field";
import type { Var } from "../form-fields/variables-field";

export interface ResourceFormState {
  __step: Step;
  /** Reveal the full step flow (builder, sizing, variables, storage,
   *  advanced). Off by default → the short fast path; sensible defaults
   *  fill the hidden steps. Chosen on the first (kind) step. */
  advancedSetup: boolean;
  kindId: string;
  name: string;
  version: string | null;
  src: "github" | "gitlab";
  repo: string;
  /** Bound repo's portable "owner/repo", mirrored from the source step so the
   *  generated manifest can bind it (`repo` itself holds the opaque gitRepoId). */
  repoFullName: string;
  branch: string;
  root: string;
  autoDeploy: boolean;
  previewBranches: boolean;
  builderId: string;
  registry: string;
  image: string;
  tag: string;
  ports: Port[];
  /** HTTP health-check path probed on the primary port. Empty = no
   *  container healthcheck (process liveness only). Mapped to the same
   *  portable wget||curl `CMD-SHELL` cmd the service settings card writes
   *  (`healthcheck-http.ts`): the manifest + swarm driver honor it. */
  healthPath: string;
  healthInterval: number;
  healthTimeout: number;
  healthRetries: number;
  /** Static-kind only: serve index.html for unmatched routes (SPA). */
  spa: boolean;
  variables: Var[];
  linkedSecrets: Record<string, boolean>;
  presetId: string;
  customCpu: number;
  customMem: number;
  replicas: number;
  placement: string;
  pinnedNodeId: string | null;
  /** The pinned server's NAME. Set together with `pinnedNodeId` and never
   *  alone: the id is what the picker selects on, the name is what the
   *  manifest carries (a manifest is portable, an id is install-local). */
  pinnedServerName: string | null;
  /** Database-only: expose via the Caddy public proxy. OFF by default. */
  publicEnabled: boolean;
  /** Postgres-only: enabled extensions (canonical CREATE EXTENSION names).
   *  Staged into the manifest at create time. */
  extensions: string[];
  /** Database-only: put this database inside an existing server instead of
   *  giving it a container of its own. Null = dedicated, which is the
   *  default and what every database was before servers could be shared.
   *  The NAME (not the id) is what the manifest declares, so it stays
   *  portable across installs. */
  hostName: string | null;
  /** Database-only: machine a dedicated database runs on, by server name. Null
   *  = not picked, which the create resolves to the control plane. Separate
   *  from `pinnedServerName`, which belongs to a service's Placement step. */
  databaseServerName: string | null;
  /** Cap on this database's connections when it shares a server. Null =
   *  uncapped. Meaningless on a dedicated server, where the whole budget is
   *  already its own. */
  connectionLimit: number | null;
}

export const resourceDefaults: ResourceFormState = {
  __step: "kind",
  advancedSetup: false,
  kindId: "",
  name: "",
  version: null,
  src: "github",
  repo: "",
  repoFullName: "",
  // Empty until a repo is bound: the BranchPicker seeds it from that repo's
  // real default branch (git.listBranches). A literal "main" here was never
  // replaced, so a master-default repo was inspected and built at a branch it
  // does not have.
  branch: "",
  root: "",
  autoDeploy: true,
  previewBranches: true,
  builderId: "railpack",
  registry: "",
  image: "",
  tag: "latest",
  ports: [{ port: 3000, protocol: "http", public: true, host: "" }],
  // Empty by default: a prefilled "/healthz" would ship a probe most apps
  // don't serve, and a failing healthcheck blocks every rollout (swarm
  // aborts on any failed task). Opt-in, honestly.
  healthPath: "",
  healthInterval: 10,
  healthTimeout: 3,
  healthRetries: 3,
  spa: true,
  variables: [],
  linkedSecrets: {},
  presetId: "small",
  customCpu: 0.5,
  customMem: 512,
  replicas: 1,
  placement: "any",
  pinnedNodeId: null,
  pinnedServerName: null,
  publicEnabled: false,
  extensions: [],
  hostName: null,
  databaseServerName: null,
  connectionLimit: null,
};
