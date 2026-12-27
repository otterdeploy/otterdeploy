/**
 * Runs the organization's health checks from this server, on their schedule,
 * and tells people when one goes down or comes back.
 *
 * One vantage: these are checks FROM the control plane. If this server is
 * down, nothing is checked, and that time reads as unknown rather than as
 * anybody's outage.
 */
import { CHECK_STATE_LABEL, type CheckState } from "@otterdeploy/shared/monitoring";
import { sleep } from "@otterdeploy/shared/promise";
import { log } from "evlog";

import { runBackgroundPass } from "../lib/background-pass";
import { controlPlaneEgressDenylist } from "../lib/egress-denylist";
import { egressAllowlist } from "../lib/egress-options";
import { emitPlatformEvent } from "../notifications/emit";
import { publishOrgEvent } from "../routers/project/project-event-bus";
import { recordRound } from "./history";
import { probe, type ProbeOutcome, type ProbePolicy } from "./probe";
import { claimDueChecks, type DueCheck, settleRound } from "./state";
import { keepHistory, markMaintenance, rollUp } from "./upkeep";

const TICK_MS = 5_000;
const UPKEEP_MS = 60_000;
const RETENTION_MS = 60 * 60_000;
/** Rounds in flight at once. What is due beyond it waits for a free slot. */
const MAX_IN_FLIGHT = 20;
/** A failed attempt is tried once more before anyone is told. */
const RETRY_DELAY_MS = 2_000;

const EVENT = {
  up: "check.recovered",
  degraded: "check.degraded",
  down: "check.down",
} as const;

async function announce(
  check: DueCheck,
  change: { from: CheckState; to: CheckState },
  outcome: ProbeOutcome,
): Promise<void> {
  if (change.to === "unknown") return;
  const title = {
    up: `${check.name} is back up`,
    degraded: `${check.name} needs attention`,
    down: `${check.name} is down`,
  }[change.to];
  await emitPlatformEvent({
    organizationId: check.organizationId,
    eventId: EVENT[change.to],
    title,
    message: outcome.message ?? `${check.target} is answering again.`,
    subject: { kind: "check", id: check.id, label: check.name },
    data: { check: check.name, target: check.target, was: CHECK_STATE_LABEL[change.from] },
  });
}

/** One round: probe (twice if it fails), store, and announce what changed. */
export async function runRound(
  check: DueCheck,
  policy: ProbePolicy,
  options: { attempt?: typeof probe; retryDelayMs?: number } = {},
): Promise<void> {
  const attempt = options.attempt ?? probe;
  let outcome = await attempt(check, policy);
  if (outcome.state === "down") {
    await sleep(options.retryDelayMs ?? RETRY_DELAY_MS);
    outcome = await attempt(check, policy);
  }
  const settled = await settleRound(check, outcome);
  if (!settled) return;
  const recorded = await recordRound(check, outcome);
  if (recorded.isErr()) {
    log.warn({ checks: { event: "history-failed", check: check.id }, error: recorded.error });
  }
  if (settled.changed) publishOrgEvent(check.organizationId, "monitoring");
  if (settled.announce) await announce(check, settled.announce, outcome);
}

async function readPolicy(): Promise<ProbePolicy> {
  const [denylist, allowAddresses] = await Promise.all([
    controlPlaneEgressDenylist(),
    egressAllowlist(),
  ]);
  return { ownAddresses: denylist.blockedAddresses, allowAddresses };
}

/** Start running checks. Returns a stop handle. */
export function startCheckRunner(): () => void {
  let inFlight = 0;
  let ready = false;
  let stopped = false;

  const tick = async () => {
    if (!ready || stopped) return;
    const due = await claimDueChecks(MAX_IN_FLIGHT - inFlight);
    if (due.length === 0) return;
    const policy = await readPolicy();
    for (const check of due) {
      inFlight++;
      runBackgroundPass("check-round", () =>
        runRound(check, policy).finally(() => {
          inFlight--;
        }),
      );
    }
  };
  const retain = async () => {
    await keepHistory();
    // Rounds need their partitions: nothing runs until they exist once.
    ready = true;
  };
  const upkeep = async () => {
    if (!ready) return;
    await markMaintenance();
    await rollUp();
  };

  runBackgroundPass("check-history", retain);
  const timers = [
    setInterval(() => runBackgroundPass("check-runner", tick), TICK_MS),
    setInterval(() => runBackgroundPass("check-upkeep", upkeep), UPKEEP_MS),
    // Retried every minute until the first success, then hourly.
    setInterval(() => {
      if (!ready) runBackgroundPass("check-history", retain);
    }, UPKEEP_MS),
    setInterval(() => runBackgroundPass("check-history", retain), RETENTION_MS),
  ];
  for (const timer of timers) timer.unref();
  return () => {
    stopped = true;
    for (const timer of timers) clearInterval(timer);
  };
}
