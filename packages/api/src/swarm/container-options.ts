/**
 * {@link ContainerOptions} in the words of each engine API: a swarm service's
 * ContainerSpec, and a plain container's HostConfig.
 */
import type { HostConfig } from "@otterdeploy/docker";
import type { ContainerOptions } from "@otterdeploy/shared/container-options";

import { omitUndefined } from "@otterdeploy/shared/object";

import type { SwarmContainerSpec, SwarmTmpfsMount } from "./spec-types";

const SHM = "/dev/shm";

/** The filesystems in memory. Both engines take them as mounts. */
export function tmpfsMounts(options: ContainerOptions): SwarmTmpfsMount[] {
  return (options.tmpfs ?? []).map(({ target, sizeBytes, mode }) => ({
    Type: "tmpfs",
    Target: target,
    ...(sizeBytes || mode
      ? { TmpfsOptions: omitUndefined({ SizeBytes: sizeBytes, Mode: mode }) }
      : {}),
  }));
}

/** A swarm service has no field for the size of /dev/shm, but a tmpfs mounted
 *  there is the same thing. One the file mounts itself wins. */
export function swarmTmpfsMounts(options: ContainerOptions): SwarmTmpfsMount[] {
  const mounts = tmpfsMounts(options);
  if (!options.shmSizeBytes || mounts.some((m) => m.Target === SHM)) return mounts;
  return [
    ...mounts,
    { Type: "tmpfs", Target: SHM, TmpfsOptions: { SizeBytes: options.shmSizeBytes } },
  ];
}

const ulimitsOf = (options: ContainerOptions) =>
  options.ulimits?.map(({ name, soft, hard }) => ({ Name: name, Soft: soft, Hard: hard }));

export function swarmContainerOptions(options: ContainerOptions): Partial<SwarmContainerSpec> {
  return omitUndefined({
    Hostname: options.hostname,
    Dir: options.workingDir,
    Init: options.init,
    Ulimits: ulimitsOf(options),
    Hosts: options.extraHosts?.map(({ host, address }) => `${address} ${host}`),
    CapabilityAdd: options.capAdd?.map((name) => `CAP_${name}`),
    CapabilityDrop: options.capDrop?.map((name) => `CAP_${name}`),
    Sysctls: options.sysctls,
  });
}

/** All but the mounts, which the caller has more of. */
export function hostConfigOptions(options: ContainerOptions): Partial<HostConfig> {
  return omitUndefined({
    ShmSize: options.shmSizeBytes,
    Init: options.init,
    Ulimits: ulimitsOf(options),
    ExtraHosts: options.extraHosts?.map(({ host, address }) => `${host}:${address}`),
    CapAdd: options.capAdd,
    CapDrop: options.capDrop,
    Sysctls: options.sysctls,
  });
}
