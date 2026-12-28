/**
 * Is what a rollout is about to write (or just wrote) still what is saved?
 *
 * Rolls of one service queue up inside the control plane (./roll-lock.ts), but
 * the builder rolls from a process of its own. A pause saved while a build's
 * rollout is under way must not be answered with the running replicas that
 * rollout read earlier.
 */
import { getServiceRecord, type ServiceRecord } from "./queries";

/** Columns that move with every roll, or record how the last one went. */
const NOT_CONFIG = new Set(["forceUpdateCounter", "envAppliedAt", "updatedAt", "status"]);

const encode = (value: unknown): string =>
  JSON.stringify(value, (key: string, field: unknown) => (NOT_CONFIG.has(key) ? undefined : field));

/** Everything a runtime spec is built from. Child rows are compared as a set:
 *  their queries promise no order. */
function configOf(record: ServiceRecord): string {
  const rows = [record.ports, record.env, record.mounts].map((list) =>
    list.map((row) => encode(row)).toSorted(),
  );
  return encode([record.resource, record.service, rows]);
}

const reload = (record: ServiceRecord) =>
  getServiceRecord(record.resource.projectId, record.resource.id);

/** The saved config is no longer the one `record` holds. A service deleted
 *  meanwhile is not newer config; its delete tears the runtime down itself. */
export async function configChanged(record: ServiceRecord): Promise<boolean> {
  const saved = await reload(record);
  return saved !== undefined && configOf(saved) !== configOf(record);
}

/** The service was paused, resumed or scaled since `record` was read. */
export async function runStateChanged(record: ServiceRecord): Promise<boolean> {
  const saved = await reload(record);
  return (
    saved !== undefined &&
    (saved.service.replicas !== record.service.replicas ||
      saved.service.pausedReplicas !== record.service.pausedReplicas)
  );
}
