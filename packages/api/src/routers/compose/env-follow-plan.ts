/**
 * Which of a stack child's variables follow its compose file, decided from
 * three sides: what the file says now, what it last gave this service, and what
 * the service has. A value that is still what the file gave was never touched
 * and follows it. Anything else is the operator's, a deleted key included.
 * PURE.
 */

export interface EnvRow {
  key: string;
  value: string;
  sealed: boolean;
}

export interface EnvFollowPlan {
  set: Array<{ key: string; value: string }>;
  remove: string[];
  /** The file changed these, and the service keeps its own. Names only. */
  kept: string[];
}

type Fate = "set" | "remove" | "kept" | "nothing";

/** One variable the service has. */
function fateOfRow(row: EnvRow, now: string | undefined, before: string | undefined): Fate {
  if (row.sealed) return "kept";
  if (row.value === now) return "nothing";
  if (before === undefined || row.value !== before) return "kept";
  return now === undefined ? "remove" : "set";
}

/** One the service lacks: new in the file, or deleted here. Without a record
 *  the two cannot be told apart. */
function fateOfMissing(recorded: boolean, now?: string, before?: string): Fate {
  if (now === undefined) return "nothing";
  return recorded && before === undefined ? "set" : "kept";
}

export function planEnvFollow(input: {
  file: Readonly<Record<string, string>>;
  /** Null when it was never recorded and cannot be told: then nothing that
   *  differs is assumed to be untouched. */
  base: Readonly<Record<string, string>> | null;
  rows: readonly EnvRow[];
}): EnvFollowPlan {
  const { file } = input;
  const base = input.base ?? {};
  const recorded = input.base !== null;
  const rows = new Map(input.rows.map((row) => [row.key, row]));
  const plan: EnvFollowPlan = { set: [], remove: [], kept: [] };
  for (const key of new Set([...Object.keys(file), ...Object.keys(base)])) {
    const now = file[key];
    const before = base[key];
    // The file says what it said last time: nothing to bring along.
    if (recorded && now === before) continue;
    const row = rows.get(key);
    const fate = row ? fateOfRow(row, now, before) : fateOfMissing(recorded, now, before);
    if (fate === "set" && now !== undefined) plan.set.push({ key, value: now });
    if (fate === "remove") plan.remove.push(key);
    if (fate === "kept") plan.kept.push(key);
  }
  return plan;
}
