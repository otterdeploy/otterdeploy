/**
 * A service's spec as the swarm takes it, made against the live engine: extra
 * networks that exist, a node that has the image, files that reach the task.
 */
import type { Docker } from "@otterdeploy/docker";
import type { RequestLogger } from "evlog";

import type { SwarmServiceSpec } from "./service";
import type { ShippedFiles } from "./shipped-files";

import { deployLogOf } from "../lib/deploy-log";
import { applyableSwarmExtraNetworks } from "./extra-networks";
import { buildServiceSpec } from "./internals";
import { pinLocalImage } from "./local-image-placement";
import { placeFiles } from "./shipped-files";

/** A folder or file the app may have meant to write to. Said, because from
 *  inside the container it only shows when a write fails, or is gone later. */
async function sayWhatIsNotKept(spec: SwarmServiceSpec, files: ShippedFiles): Promise<void> {
  if (files.notKept.length === 0) return;
  const deployLog = deployLogOf(spec.deploymentId, "deploy");
  deployLog.line(
    `This service runs on another server and gets a copy of its files there. What it writes to ` +
      `${files.notKept.join(", ")} is not kept; use a named volume for data.`,
  );
  await deployLog.close();
}

export async function engineSpecFor(
  docker: Docker,
  spec: SwarmServiceSpec,
  networkName: string,
  rlog?: RequestLogger,
) {
  // Filter the extras against the live daemon FIRST: swarm rejects the whole
  // create or update if any Networks target is missing or not an overlay.
  const extraNetworks = await applyableSwarmExtraNetworks(docker, spec, networkName, rlog);
  const placed = await placeFiles(docker, await pinLocalImage(docker, spec));
  if (placed.files) await sayWhatIsNotKept(spec, placed.files);
  return buildServiceSpec({ ...placed, extraNetworks }, networkName);
}
