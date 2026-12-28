/**
 * Barrel re-export for the service-router query layer.
 *
 * Implementation is split across files in this folder to keep each module
 * under the project's 350-line cap:
 *   - service.ts: service_resource CRUD + helpers
 *   - ports.ts:   service_port CRUD
 *   - env.ts:     service_env_var CRUD + cross-resource ref lookups
 */

import type {
  resource,
  serviceEnvVar,
  serviceMount,
  servicePort,
  serviceResource,
} from "@otterdeploy/db/schema/project";

export type ResourceRow = typeof resource.$inferSelect;
export type ServiceResourceRow = typeof serviceResource.$inferSelect;
export type ServicePortRow = typeof servicePort.$inferSelect;
export type ServiceEnvVarRow = typeof serviceEnvVar.$inferSelect;
/** Who wrote an env row. Only `manifest` rows are the manifest's to prune;
 *  see serviceEnvVar.source (od-y64.8). */
export type EnvVarSource = ServiceEnvVarRow["source"];
export type ServiceMountRow = typeof serviceMount.$inferSelect;

export interface ServiceRecord {
  resource: ResourceRow;
  service: ServiceResourceRow;
  ports: ServicePortRow[];
  env: ServiceEnvVarRow[];
  mounts: ServiceMountRow[];
}

export {
  createServiceRecord,
  deleteServiceRecord,
  getServiceRecord,
  getServiceRecordByName,
  listServiceRecordsByProject,
  updateServiceRecord,
  updateServiceResourceStatus,
  type CreateServiceInput,
  type UpdateServiceInput,
} from "./service";

export {
  bumpForceUpdateCounter,
  markServiceEnvApplied,
  markServicePaused,
  markServiceResumed,
  setPublicExposure,
  setServicePublicDomain,
  setResourcePlacement,
} from "./service-state";

export { getPrimaryHttpPort, listServicePorts, replaceServicePorts } from "./ports";

export {
  bulkReplaceServiceEnvVars,
  bulkReplaceServiceEnvVarsAt,
  deleteServiceEnvVar,
  findExternalDependents,
  findServiceDependentsByName,
  listServiceEnvVars,
  listServiceEnvVarsForResources,
  resolveResourceForPreview,
  upsertServiceEnvVar,
} from "./env";

export {
  getComposeStackByName,
  getStackChildByComposeService,
  getStackRefIdentity,
  type StackRefIdentity,
} from "./stack";

export {
  deletePreviewServiceEnvVar,
  listPreviewServiceEnvVars,
  upsertPreviewServiceEnvVar,
} from "./env-preview";

export { bulkReplaceServiceMounts, upsertServiceMount } from "./mounts";
