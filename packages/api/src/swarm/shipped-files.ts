/**
 * Files the platform holds for a service, on a server that is not this one.
 *
 * A stack's supporting files (`./php.ini`), a repo's bind sources and a
 * service's file mounts are written to the control plane's disk and bind
 * mounted from there. A task on an added server found no such path and was
 * refused: "bind source path does not exist". So:
 *
 *   - a service that may run anywhere runs here, beside its files, the way a
 *     locally built image does (./local-image-placement.ts);
 *   - a service placed on another server, or one this node takes no tasks for,
 *     gets each file as a swarm secret. The swarm brings it to the task,
 *     wherever that is, so a moved service finds its files too.
 *
 * Secrets, not configs: both are files of up to 500 kB that a container cannot
 * change, but a config can be read back by anyone who reaches the engine, and
 * whether a file holds a password is not for us to guess. The name carries a
 * hash of the content, so an edited file is a new secret and rolls the service.
 */
import type { Docker } from "@otterdeploy/docker";

import { DATA_ROOT } from "@otterdeploy/shared/paths";
import { Result, TaggedError } from "better-result";
import { createHash } from "node:crypto";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";

import type { SpecMount } from "./file-mounts";
import type { SwarmFileSecret } from "./spec-types";

import { PLATFORM } from "../constants";
import { isSwarmNodeId } from "./placement";

/** The swarm's own limit: a secret has to be smaller than this. */
const MAX_FILE_BYTES = 500 * 1024;
/** Every file is a line in the service's spec, which the swarm keeps in memory
 *  on each manager. A folder with more than this belongs in an image. */
const MAX_FILES = 200;
const SERVICE_LABEL = "otterdeploy.files.service";

class FilesNotShippedError extends TaggedError("FilesNotShippedError")<{
  message: string;
}>() {
  constructor(problem: string) {
    super({
      message:
        `${problem} This service runs on another server, so its files have to be sent there. ` +
        "Put it in the image instead, or place the service on the control plane's server.",
    });
  }
}

/** What a service's spec carries in place of the bind mounts. */
export interface ShippedFiles {
  secrets: SwarmFileSecret[];
  /** Folders that were bind mounted: they start empty, as a bind mount would
   *  hide what the image has there, and the secrets fill them. */
  folders: string[];
  /** Mounts the file did not mark read-only, for the deploy log. */
  notKept: string[];
}

interface FilesSpec {
  serviceName: string;
  mounts: SpecMount[];
  placementNodeId?: string | null;
}

const isOurs = (mount: SpecMount): boolean =>
  mount.Type === "bind" &&
  [`${DATA_ROOT}/orgs/`, `${PLATFORM.files.root}/`].some((root) => mount.Source.startsWith(root));

/** Where the service's tasks go: "here" is this daemon's node. */
async function placeOf(
  docker: Docker,
  placementNodeId: string | null | undefined,
): Promise<{ kind: "here" | "elsewhere" } | { kind: "pin"; nodeId: string }> {
  const info = await docker.system.info();
  if (info.isErr()) throw info.error;
  const here = info.value.Swarm?.NodeID;
  if (!isSwarmNodeId(here)) return { kind: "here" };
  if (placementNodeId) return { kind: placementNodeId === here ? "here" : "elsewhere" };
  const nodes = await docker.nodes.list({});
  if (nodes.isErr()) throw nodes.error;
  if (nodes.value.length <= 1) return { kind: "here" };
  const mine = nodes.value.find((node) => node.ID === here);
  return mine?.Spec?.Availability === "active"
    ? { kind: "pin", nodeId: here }
    : { kind: "elsewhere" };
}

interface LocalFile {
  target: string;
  content: Buffer;
  mode: number;
}

async function readOne(path: string, target: string): Promise<LocalFile> {
  const { mode, size } = await stat(path);
  if (size >= MAX_FILE_BYTES) {
    throw new FilesNotShippedError(`${target} is ${Math.ceil(size / 1024)} kB, over 500 kB.`);
  }
  // The swarm takes no empty secret, and an empty file still has to exist
  // (`__init__.py`, `.gitkeep`): a line break is the least it can hold.
  const content = size === 0 ? Buffer.from("\n") : await readFile(path);
  return { target, content, mode: mode & 0o555 };
}

/** The files below a folder. A symlink is followed inside the folder and
 *  skipped when it leaves it, or leads nowhere. */
async function readFolder(folder: string, target: string): Promise<LocalFile[]> {
  const root = await realpath(folder);
  const files: LocalFile[] = [];
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    const path = join(entry.parentPath, entry.name);
    const real = await Result.tryPromise(() => realpath(path));
    if (real.isErr() || !real.value.startsWith(root + sep)) continue;
    if (!(await stat(real.value)).isFile()) continue;
    if (files.length >= MAX_FILES) {
      throw new FilesNotShippedError(`${target} holds more than ${MAX_FILES} files.`);
    }
    files.push(await readOne(real.value, join(target, relative(root, path))));
  }
  return files;
}

async function readMount(mount: SpecMount): Promise<{ files: LocalFile[]; isFolder: boolean }> {
  const seen = await Result.tryPromise(() => stat(mount.Source));
  if (seen.isErr()) {
    throw new FilesNotShippedError(`The stack has no file or folder for ${mount.Target}.`);
  }
  return seen.value.isDirectory()
    ? { files: await readFolder(mount.Source, mount.Target), isFolder: true }
    : { files: [await readOne(mount.Source, mount.Target)], isFolder: false };
}

const hash = (value: string | Buffer, length: number) =>
  createHash("sha256").update(value).digest("hex").slice(0, length);

const secretName = (serviceName: string, content: Buffer) =>
  `od-file-${hash(serviceName, 12)}-${hash(content, 24)}`;

/** The service's secrets as the swarm holds them, id by name. */
async function secretsOf(docker: Docker, serviceName: string): Promise<Map<string, string>> {
  const listed = await docker.secrets.list({
    filters: { label: [`${SERVICE_LABEL}=${serviceName}`] },
  });
  if (listed.isErr()) throw listed.error;
  return new Map(
    listed.value.flatMap((secret) =>
      secret.ID && secret.Spec?.Name ? [[secret.Spec.Name, secret.ID] as const] : [],
    ),
  );
}

async function ensureSecrets(
  docker: Docker,
  serviceName: string,
  files: LocalFile[],
): Promise<SwarmFileSecret[]> {
  const contents = new Map(files.map((f) => [secretName(serviceName, f.content), f.content]));
  let ids = await secretsOf(docker, serviceName);
  const missing = [...contents].filter(([name]) => !ids.has(name));
  let refused: Error | null = null;
  for (const [name, content] of missing) {
    const created = await docker.secrets.create({
      Name: name,
      Labels: { "otterdeploy.managed": "true", [SERVICE_LABEL]: serviceName },
      Data: content.toString("base64"),
    });
    if (created.isErr()) refused = created.error;
  }
  // Read back rather than taken from the answers: one that another process
  // created at the same moment is there all the same.
  if (missing.length > 0) ids = await secretsOf(docker, serviceName);
  return files.map(({ target, content, mode }) => {
    const name = secretName(serviceName, content);
    const id = ids.get(name);
    if (!id) throw refused ?? new Error(`the swarm did not keep the file for ${target}`);
    return {
      SecretID: id,
      SecretName: name,
      File: { Name: target, UID: "0", GID: "0", Mode: mode },
    };
  });
}

/** `spec` pinned beside its files, or carrying them, or as it was. */
export async function placeFiles<T extends FilesSpec>(
  docker: Docker,
  spec: T,
): Promise<T & { files?: ShippedFiles }> {
  const ours = spec.mounts.filter(isOurs);
  if (ours.length === 0) return spec;
  const place = await placeOf(docker, spec.placementNodeId);
  if (place.kind === "here") return spec;
  if (place.kind === "pin") return { ...spec, placementNodeId: place.nodeId };

  const read = await Promise.all(ours.map(readMount));
  const all = read.flatMap((mount) => mount.files);
  if (all.length > MAX_FILES) {
    throw new FilesNotShippedError(`It mounts more than ${MAX_FILES} files.`);
  }
  return {
    ...spec,
    mounts: spec.mounts.filter((mount) => !isOurs(mount)),
    files: {
      secrets: await ensureSecrets(docker, spec.serviceName, all),
      folders: ours.flatMap((mount, i) => (read[i]?.isFolder ? [mount.Target] : [])),
      notKept: ours.flatMap((mount) => (mount.ReadOnly ? [] : [mount.Target])),
    },
  };
}

function secretNamesIn(spec: { TaskTemplate?: Record<string, unknown> } | undefined): string {
  // Only ever searched for names that are hashes, so the JSON will do.
  return JSON.stringify(spec?.TaskTemplate ?? {});
}

/**
 * Remove the service's secrets that neither its spec nor its previous one
 * names: the swarm goes back to the previous spec when an update fails, and
 * that version needs its files. Best effort; the next update tries again.
 */
export async function dropUnusedFiles(
  docker: Docker,
  serviceName: string,
  serviceId: string | null,
): Promise<void> {
  await Result.tryPromise(async () => {
    const secrets = await secretsOf(docker, serviceName);
    if (secrets.size === 0) return;
    let inUse = "";
    if (serviceId) {
      const inspected = await docker.services.getService(serviceId).inspect();
      if (inspected.isErr()) throw inspected.error;
      const { Spec, PreviousSpec } = inspected.value;
      inUse = secretNamesIn(Spec) + secretNamesIn(PreviousSpec);
    }
    for (const [name, id] of secrets) {
      if (!inUse.includes(name)) await docker.secrets.getSecret(id).remove();
    }
  });
}
