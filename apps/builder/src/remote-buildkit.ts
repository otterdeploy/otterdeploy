/**
 * An operator's own BuildKit (`BUILDKIT_HOST`) instead of the sandbox the
 * builder provisions: what it is, how it is reached, and what it needs from a
 * service before a build may start on it.
 *
 * The point of building on another machine is that this one does not have to
 * hold the result. So with an operator's BuildKit the image goes from there
 * straight to the registry (direct-push.ts), and the layer cache stays there.
 *
 * PURE except for the certificate check, which looks at the filesystem.
 */

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";

/** The two settings, read from the env schema by the caller. */
export interface BuildkitConfig {
  /** `BUILDKIT_HOST`: empty means the builder's own sandbox. */
  host: string;
  /** `BUILDKIT_TLS_DIR`: directory with ca.pem, cert.pem and key.pem, or empty. */
  tlsDir: string;
}

/** The names BuildKit's own TLS guide and `DOCKER_CERT_PATH` use, by the
 *  buildx driver option each one fills. */
const TLS_FILES = { cacert: "ca.pem", cert: "cert.pem", key: "key.pem" } as const;

const trimmed = (config: BuildkitConfig): BuildkitConfig => ({
  host: config.host.trim(),
  tlsDir: config.tlsDir.trim(),
});

/** Did the operator supply a BuildKit at all? */
export function isOperatorBuildkit(config: BuildkitConfig): boolean {
  return config.host.trim() !== "";
}

/**
 * Is that BuildKit somewhere this host's Docker cannot be assumed to be?
 *
 * `unix://` and `docker-container://` are this machine by definition. A
 * `tcp://` address might be, but nothing in it says so, and an image loaded
 * back over the network is exactly what a build machine is there to avoid.
 */
export function isRemoteBuildkit(host: string): boolean {
  return /^(?:tcp|ssh|kube-pod):\/\//i.test(host.trim());
}

/** The buildx builder registration for this config. A TLS config gets a name
 *  of its own, because an existing registration is recognised by its endpoint
 *  alone and would keep dialling without the certificates. */
export function buildkitBuilderName(config: BuildkitConfig, plainName: string): string {
  const { host, tlsDir } = trimmed(config);
  if (tlsDir === "") return plainName;
  const id = createHash("sha256").update(`${host}\0${tlsDir}`).digest("hex").slice(0, 8);
  return `otterdeploy-remote-${id}`;
}

/** `--driver-opt` for the client certificates, or nothing without them. */
export function buildkitTlsFlags(config: BuildkitConfig): string[] {
  const { tlsDir } = trimmed(config);
  if (tlsDir === "") return [];
  const options = Object.entries(TLS_FILES).map(([name, file]) => `${name}=${join(tlsDir, file)}`);
  return ["--driver-opt", options.join(",")];
}

/** Why the certificates cannot be used, or null when they can (or none are
 *  configured). Checked first: buildx reports a missing file as a connection
 *  that did not come up. */
export function buildkitTlsProblem(
  config: BuildkitConfig,
  exists: (path: string) => boolean = existsSync,
): string | null {
  const { host, tlsDir } = trimmed(config);
  if (tlsDir === "") return null;
  if (!/^tcp:\/\//i.test(host)) {
    return `BUILDKIT_TLS_DIR is set, but client certificates only apply to a tcp:// BuildKit and BUILDKIT_HOST is ${host}. Unset one of them.`;
  }
  const missing = Object.values(TLS_FILES).filter((file) => !exists(join(tlsDir, file)));
  if (missing.length === 0) return null;
  return `BUILDKIT_TLS_DIR (${tlsDir}) has no ${missing.join(", ")}. It must hold ca.pem, cert.pem and key.pem.`;
}

const LOOPBACK = /^tcp:\/\/(?:localhost|127\.\d+\.\d+\.\d+|\[::1\])(?::|$)/i;

/** What is wrong with an unauthenticated `tcp://` BuildKit, or null when the
 *  connection is authenticated or never leaves the machine. */
export function unauthenticatedBuildkitWarning(config: BuildkitConfig): string | null {
  const { host, tlsDir } = trimmed(config);
  if (tlsDir !== "" || !/^tcp:\/\//i.test(host) || LOOPBACK.test(host)) return null;
  return (
    `BuildKit at ${host} is used without client certificates. Anyone who can reach that address ` +
    `can run builds on it, and source code, build secrets and registry credentials are sent to it ` +
    `unencrypted unless the network itself encrypts them. Set BUILDKIT_TLS_DIR to use TLS.`
  );
}

/**
 * Why this image cannot be built on a remote BuildKit, or null when it can.
 * Same rule as a dedicated build server (lib/build-target.ts): an image built
 * on another machine has to travel, and only a registry can carry it.
 */
export function remoteBuildRefusal(input: {
  host: string;
  imageRepository: string | null | undefined;
}): string | null {
  if (!isRemoteBuildkit(input.host) || input.imageRepository?.trim()) return null;
  return (
    `This install builds on a separate BuildKit machine (${input.host.trim()}), but the service has ` +
    `no image target, so there is nowhere to put the built image. Set an image repository (and a ` +
    `matching registry credential) on the service, then deploy again.`
  );
}
