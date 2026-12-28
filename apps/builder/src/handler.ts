/**
 * The `deploy.triggered` BullMQ handler. Replaces the stub in
 * `packages/jobs/src/jobs/deploy.ts`. Iterates the deployments named in the
 * payload and builds each in its own throwaway helper container, in series.
 *
 * Per-build isolation: rather than running the build pipeline
 * in-process, the worker spawns a fresh `docker run --rm` container per
 * deployment (see build-one.ts) and waits for it to exit. The container
 * carries the railpack/docker toolchain and holds its own DB + Redis handles,
 * so it marks deployment state and streams logs itself: the worker only
 * reads the exit code. A build that crashes, leaks disk, or OOMs takes its
 * container down with it, never the long-lived worker; the clone lives in the
 * container's filesystem and is gone the moment `--rm` fires.
 *
 * Series rather than parallel because docker builds of unrelated services on
 * the same daemon contend for it and the layer cache more than they
 * parallelize. Cross-deployment parallelism is the job of more builder hosts
 * (or bumping BUILDER_CONCURRENCY).
 */

import type { ReleaseState } from "@otterdeploy/shared/deployment-release";
import type { DeploymentId } from "@otterdeploy/shared/id";

import { reportPreviewBuildOutcome } from "@otterdeploy/api/git/preview-report";
import { closeRelease } from "@otterdeploy/api/routers/deployment/release-state";
import { env } from "@otterdeploy/env/server";
import { defineJob } from "@otterdeploy/jobs";
import { DeployTriggeredPayload, deployTriggeredJob } from "@otterdeploy/jobs/jobs/deploy";
import { idSchema } from "@otterdeploy/shared/id";
import { DATA_ROOT, buildxCacheDir, sourceTarballPath } from "@otterdeploy/shared/paths";
import { Result } from "better-result";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { cpus } from "node:os";
import { join } from "node:path";

import { resolveComposeBindDir } from "./compose-bind-dir";
import {
  buildHelperEnvFlags,
  buildHelperRunArgs,
  buildkitTlsMountFlags,
  createStackBindFlags,
  helperContainerName,
  helperHardeningFlags,
  helperHardeningFromEnv,
} from "./helper-args";
import { helperState, removeStaleHelper } from "./helper-reaper";
import { getDeploymentStatus, markFailed } from "./state";

/** Host dir holding the persistent BuildKit layer cache + buildx instance state
 *  (see buildx.ts). Bind-mounted into each helper at the same path so the cache
 *  survives the `--rm`, and shared by every build on this host. */
const CACHE_ROOT = buildxCacheDir();

interface HelperResult {
  exitCode: number;
  /** Combined stdout+stderr tail: worker-level diagnostics only; the real
   *  build logs are published to Redis/DB from inside the container. */
  tail: string;
}

/** Human-readable cause for a helper exit code, used when the pipeline never
 *  wrote a terminal status itself. 125/126/127 are docker-run's own "the
 *  container never started" codes; 137/143 are kill signals (128+SIGKILL /
 *  128+SIGTERM): a 137 mid-build is almost always the kernel OOM killer. */
function classifyHelperExit(exitCode: number): string {
  if (exitCode === HELPER_TIMED_OUT) {
    return `build exceeded the ${HELPER_TIMEOUT_MS / 60_000}-minute limit and was killed`;
  }
  if (exitCode === 125 || exitCode === 126 || exitCode === 127) {
    return `build container failed to start (exit ${exitCode})`;
  }
  if (exitCode === 137) {
    return "build was killed (exit 137, likely out of memory) before it could finish";
  }
  if (exitCode === 143) {
    return "build was terminated (exit 143, SIGTERM: host shutdown or manual stop)";
  }
  return `build process died (exit ${exitCode}) without reporting a failure`;
}

/** Hard wall-clock cap on one helper build. Without it, a `docker run` that
 *  wedges (daemon hiccup, a build step blocked on a dead network read) holds
 *  the worker slot forever and the deployment sits "building" with no
 *  terminal write. Generous: real builds finish way inside this; anything
 *  past it is stuck, not slow. */
/**
 * Logical CPUs on the docker HOST, for clamping the helper's `--cpus`.
 *
 * `os.cpus()` deliberately, not `availableParallelism()`: the latter honours
 * this process's own cgroup quota, so a CPU-limited builder would under-report
 * and clamp the helper further than necessary. Docker validates `--cpus`
 * against the host's raw CPU count, which is what /proc/cpuinfo reports even
 * from inside a container, so that is the number to compare against.
 *
 * Returns null when the platform reports nothing, which leaves `--cpus`
 * untouched rather than inventing a limit.
 */
function hostCpuCount(): number | null {
  const count = cpus().length;
  return count > 0 ? count : null;
}

const HELPER_TIMEOUT_MS = 45 * 60_000;

/** Sentinel exitCode for a build we killed at the timeout wall. */
const HELPER_TIMED_OUT = -2;

/** Host paths mounted into a helper beyond the cache: an upload build's
 *  tarball, a git stack's bind-source dir. */
interface HelperMounts {
  sourceTarball?: string;
  stackBindDir?: string | null;
}

/** The `docker run` argv of the per-deployment helper container.
 *  For a `source: "upload"` build, `sourceTarball` is the host path of the
 *  staged tarball; it's bind-mounted into the helper at the same path so the
 *  pipeline's extract step can read it (the helper does NOT mount DATA_ROOT, so
 *  the tarball must be mounted explicitly, same-path, docker-out-of-docker). */
function helperRunCommand(deploymentId: DeploymentId, opts: HelperMounts = {}): string[] {
  // A DATABASE_URL/REDIS_URL of `localhost` in the worker's env points at the
  // HELPER container itself, not the host datastore. When the worker IS the
  // compose service these already use service DNS (`postgres`/`redis`), so
  // nothing matches and we forward the raw value. But when the worker runs on
  // the HOST for local dev (`bun dev`), rewrite the loopback host to
  // `host.docker.internal` (resolvable via `--add-host` below) so the helper
  // reaches the host's Postgres/Redis. Only connection URLs are rewritten;
  // everything else forwards its raw value unchanged.
  // eslint-disable-next-line node/no-process-env
  const envFlags = buildHelperEnvFlags(process.env);

  // Mount the staged source tarball read-only at its own host path so the
  // extract step finds it (the bind source resolves on the host daemon). Gated
  // on the file existing on the host, no data folder ⇒ no tarball ⇒ the build
  // fails with a clear "uploaded source not found" from extract.ts.
  const sourceFlags =
    opts.sourceTarball && existsSync(opts.sourceTarball)
      ? ["-v", `${opts.sourceTarball}:${opts.sourceTarball}:ro`]
      : [];
  const stackBindFlags = createStackBindFlags(opts.stackBindDir ?? null, existsSync(DATA_ROOT));

  // Persist the BuildKit layer cache + the buildx instance registration across
  // these throwaway containers, but only when the data folder is actually
  // present (prod / data-folder hosts). The bind source resolves on the HOST
  // daemon (docker-out-of-docker), so the path must exist on the host, which,
  // for the compose builder service, means DATA_ROOT is mounted into it too.
  // Absent (dev) → no flags → builds run with no persistent cache, unchanged.
  const cacheFlags = existsSync(DATA_ROOT)
    ? [
        "-v",
        `${CACHE_ROOT}:${CACHE_ROOT}`,
        "-e",
        `BUILDX_CONFIG=${join(CACHE_ROOT, ".buildx-state")}`,
      ]
    : [];

  const args = buildHelperRunArgs({
    deploymentId,
    network: env.BUILDER_HELPER_NETWORK,
    image: env.BUILDER_HELPER_IMAGE,
    envFlags,
    sourceFlags: [
      ...sourceFlags,
      ...stackBindFlags,
      ...buildkitTlsMountFlags(env.BUILDKIT_TLS_DIR),
    ],
    cacheFlags,
    // eslint-disable-next-line node/no-process-env
    hardeningFlags: helperHardeningFlags(helperHardeningFromEnv(process.env), hostCpuCount()),
  });

  return args;
}

/** Run `docker <args>` against the deployment's helper container (`run` to
 *  start it, `wait` to adopt one already running) and resolve once it exits,
 *  removing the helper at the HELPER_TIMEOUT_MS wall. */
function runHelperContainer(deploymentId: DeploymentId, args: string[]): Promise<HelperResult> {
  return new Promise<HelperResult>((resolve, reject) => {
    const child = spawn("docker", args, { stdio: ["ignore", "pipe", "pipe"] });
    let tail = "";
    let timedOut = false;
    const TAIL_CAP = 16 * 1024;
    const append = (chunk: Buffer) => {
      tail = (tail + chunk.toString()).slice(-TAIL_CAP);
    };
    // At the wall: remove the named container on the daemon (which unblocks the
    // `docker run` attach) and kill the local process as a belt-and-braces.
    const timer = setTimeout(() => {
      timedOut = true;
      spawn("docker", ["rm", "-f", helperContainerName(deploymentId)], { stdio: "ignore" }).on(
        "error",
        () => undefined,
      );
      child.kill("SIGKILL");
    }, HELPER_TIMEOUT_MS);
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ exitCode: timedOut ? HELPER_TIMED_OUT : (code ?? -1), tail });
    });
  });
}

/**
 * Wait on a helper of this deployment that is already running instead of
 * starting a second one: its builder died mid-build and this job is that
 * build, redelivered. Starting fresh would collide on the container name
 * (exit 125) or, after removing it, throw away a build that is still making
 * progress. `docker wait` prints the helper's own exit code.
 */
async function adoptHelper(deploymentId: DeploymentId): Promise<HelperResult> {
  const waited = await runHelperContainer(deploymentId, [
    "wait",
    helperContainerName(deploymentId),
  ]);
  if (waited.exitCode !== 0) return { exitCode: waited.exitCode, tail: waited.tail };
  const code = Number.parseInt(waited.tail.trim().split("\n").at(-1) ?? "", 10);
  return { exitCode: Number.isInteger(code) ? code : -1, tail: "" };
}

/** Adopt this deployment's running helper, or clear a leftover one and start
 *  a fresh helper. */
async function runOrAdoptHelper(
  deploymentId: DeploymentId,
  opts: HelperMounts,
  log: { warn: (fields: Record<string, unknown>) => void },
): Promise<HelperResult> {
  const helper = await helperState(deploymentId);
  if (helper === "running") {
    log.warn({ build: { event: "helper-adopted", deploymentId } });
    return adoptHelper(deploymentId);
  }
  if (helper === "stale" && (await removeStaleHelper(deploymentId))) {
    log.warn({ build: { event: "stale-helper-removed", deploymentId } });
  }
  return runHelperContainer(deploymentId, helperRunCommand(deploymentId, opts));
}

/** Close the deployment's release, if it has one. Null when it has none. */
async function settleRelease(deploymentId: DeploymentId): Promise<ReleaseState | null> {
  const settled = await Result.tryPromise({
    try: () => closeRelease(deploymentId),
    catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
  });
  // Unreadable is treated as a hook in doubt: never a reason to run it again.
  return settled.isOk() ? settled.value : "requires-attention";
}

/** Fail a deployment whose helper is gone but never settled it, saying why. */
async function failUnconverged(
  deploymentId: DeploymentId,
  { exitCode, tail }: HelperResult,
  release: ReleaseState | null,
): Promise<{ ok: false; error: string }> {
  let reason = `${classifyHelperExit(exitCode)}: ${tail.trim().slice(-500)}`;
  if (exitCode === 0) {
    reason = "build helper exited 0 but the deployment never converged (no image produced)";
  }
  if (release === "requires-attention") {
    reason =
      "The build stopped while a hook was running. Check the database before deploying again.";
  } else if (release !== null) {
    reason = "The build stopped after its hooks ran. Deploy again to finish.";
  }
  await markFailed(deploymentId, reason).catch(() => undefined);
  return { ok: false, error: release === null ? "did not converge" : reason };
}

export function makeBuildJob() {
  return defineJob({
    name: deployTriggeredJob.name,
    schema: DeployTriggeredPayload,
    opts: deployTriggeredJob.opts,
    async handler(payload, { log }) {
      log.info({
        build: {
          event: "received",
          projectId: payload.projectId,
          gitRepoId: payload.gitRepoId,
          sha: payload.sha,
          deploymentCount: payload.deploymentIds.length,
        },
      });

      const results: Array<{ deploymentId: string; ok: boolean; error?: string }> = [];

      // The pipeline converges the row to a terminal status (running/failed)
      // itself, so a helper that exits (with ANY code) while the row is
      // still `pending`/`building` died before converging it: a no-op build
      // (redundant deploy of an already-built SHA), a docker start failure
      // (125/126/127), or a silent event-loop-drain death (Bun 1.3.14
      // intermittently drops a DB/Redis promise during client warm-up and
      // exits before markBuilding, observed on ~8-24% of helper runs). The
      // drain death is random and nothing was built or marked, so re-run the
      // helper once before repairing the row to a visible failure, never
      // strand a phantom `pending`/`building` row with an empty log pane.
      const MAX_ATTEMPTS = 2;

      for (const id of payload.deploymentIds) {
        // BullMQ payloads carry IDs as plain JSON strings; re-brand them at
        // this boundary. Both were minted server-side, so a parse failure is
        // a genuinely malformed payload and fails the job loudly.
        const deploymentId: DeploymentId = idSchema.deployment.parse(id);
        // Upload builds: the staged tarball is bind-mounted into the helper.
        const sourceTarball =
          payload.sourceKind === "tarball"
            ? sourceTarballPath(idSchema.project.parse(payload.projectId), deploymentId)
            : undefined;
        // A lookup that fails mounts nothing: the stack then reports its
        // missing bind sources at deploy, which names the problem.
        const stackBindDir = (
          await Result.tryPromise({
            try: () => resolveComposeBindDir(deploymentId),
            catch: (cause) => cause,
          })
        ).unwrapOr(null);
        let outcome: { ok: boolean; error?: string } = { ok: false, error: "not attempted" };

        for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
          try {
            const { exitCode, tail } = await runOrAdoptHelper(
              deploymentId,
              { sourceTarball, stackBindDir },
              log,
            );
            const status = await getDeploymentStatus(deploymentId).catch(() => null);
            // The helper is gone, so nothing will finish its hooks any more.
            const release = await settleRelease(deploymentId);

            // An operator cancelled while this was building: the control plane
            // wrote `cancelled` and THEN force-removed the container, so the
            // non-zero exit we just saw is the cancellation itself, not a
            // failure. Stop here. Retrying would relaunch the very build they
            // asked us to stop, and marking it failed would overwrite their
            // intent with a red row.
            if (status === "cancelled") {
              log.info({ build: { event: "cancelled", deploymentId, exitCode, attempt } });
              outcome = { ok: false, error: "cancelled" };
              break;
            }

            const unconverged = status === "pending" || status === "building";

            // A deployment with hooks is never tried again: they may have run.
            if (unconverged && release === null && attempt < MAX_ATTEMPTS) {
              log.warn({
                build: { event: "retry-unconverged", deploymentId, exitCode, attempt },
              });
              continue;
            }
            if (unconverged) {
              outcome = await failUnconverged(deploymentId, { exitCode, tail }, release);
            } else if (exitCode === 0) {
              outcome = { ok: true };
            } else {
              // build-one.ts exits 1 after the pipeline has already marked
              // the row failed. The row is terminal, just report it.
              outcome = { ok: false, error: `build exited ${exitCode}` };
            }
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            await markFailed(deploymentId, `failed to spawn build container: ${message}`).catch(
              () => undefined,
            );
            outcome = { ok: false, error: message };
          }
          break;
        }

        // Reclaim the staged tarball now that every attempt is done (the worker
        // has DATA_ROOT mounted read-write; the helper only had it read-only).
        if (sourceTarball) await rm(sourceTarball, { force: true }).catch(() => undefined);

        results.push({ deploymentId: id, ...outcome });
        // Preview deploys converge their PR comment + commit status here, the
        // one place that sees every terminal outcome (pipeline success, build
        // failure, container that never started). No-op for non-preview
        // deployments; never throws.
        await reportPreviewBuildOutcome(deploymentId);
      }

      log.info({
        build: {
          event: "batch-complete",
          projectId: payload.projectId,
          sha: payload.sha,
          succeeded: results.filter((r) => r.ok).length,
          failed: results.filter((r) => !r.ok).length,
        },
      });
      return { results };
    },
  });
}
