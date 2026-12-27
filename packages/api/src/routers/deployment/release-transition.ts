/** What a release may do next, as pure functions over its stored row. */
import type { deploymentRelease } from "@otterdeploy/db/schema/project";
import type {
  ReleasePhase,
  ReleaseState,
  ReleaseStep,
} from "@otterdeploy/shared/deployment-release";

import { TaggedError } from "better-result";

export class ReleaseStateError extends TaggedError("ReleaseStateError")<{ message: string }>() {}

export interface ReleaseChange {
  state?: ReleaseState;
  step?: ReleaseStep;
  failedPhase?: ReleasePhase;
  errorMessage?: string;
}

type ReleaseRow = Pick<
  typeof deploymentRelease.$inferSelect,
  "state" | "steps" | "failedPhase" | "errorMessage"
>;

const NEXT: Record<ReleaseState, readonly ReleaseState[]> = {
  "pre-deploy": ["pre-deploy", "deploying", "complete", "requires-attention"],
  deploying: ["deploying", "post-deploy", "complete", "requires-attention"],
  "post-deploy": ["post-deploy", "complete", "requires-attention"],
  complete: [],
  "requires-attention": [],
};

const refuse = (message: string): never => {
  throw new ReleaseStateError({ message });
};

const isStep = (a: ReleaseStep, b: ReleaseStep) => a.phase === b.phase && a.index === b.index;

function withStep(steps: ReleaseStep[], step: ReleaseStep): ReleaseStep[] {
  const existing = steps.find((s) => isStep(s, step));
  if (step.status === "running") {
    const inOrder = step.index === steps.filter((s) => s.phase === step.phase).length;
    if (existing || !inOrder || steps.some((s) => s.status !== "succeeded")) {
      return refuse("A hook command cannot run twice or out of order");
    }
    return [...steps, step];
  }
  if (existing?.status !== "running" || existing.commandDigest !== step.commandDigest) {
    return refuse("That outcome does not belong to a running hook command");
  }
  return steps.map((s) => (isStep(s, step) ? step : s));
}

/** The row after `change`. Throws when the change contradicts what is stored. */
export function nextRelease(row: ReleaseRow, change: ReleaseChange): ReleaseRow {
  const state = change.state ?? row.state;
  if (!NEXT[row.state].includes(state)) {
    return refuse(`A release cannot go from ${row.state} to ${state}`);
  }
  const steps = change.step ? withStep(row.steps, change.step) : row.steps;
  const moved = state !== row.state && state !== "requires-attention";
  if (moved && row.steps.some((s) => s.status !== "succeeded")) {
    return refuse("A hook command has not succeeded");
  }
  return {
    state,
    steps,
    failedPhase: change.failedPhase ?? row.failedPhase,
    errorMessage: change.errorMessage?.slice(0, 2000) ?? row.errorMessage,
  };
}

const INTERRUPTED =
  "The deployment stopped while a hook command was running. Its changes may or may not have been saved.";

/**
 * Close a release whose deployment is over. It needs attention only when a
 * command failed or never reported back; if every command that started also
 * succeeded there is nothing to repair, whatever else went wrong.
 */
export function closedRelease(row: ReleaseRow): ReleaseRow {
  const steps = row.steps.map((s) =>
    s.status === "running" ? { ...s, status: "unknown" as const } : s,
  );
  const open = steps.find((s) => s.status !== "succeeded");
  if (!open) return { ...row, state: "complete" };
  return {
    state: "requires-attention",
    steps,
    failedPhase: open.phase,
    errorMessage: row.errorMessage ?? INTERRUPTED,
  };
}
