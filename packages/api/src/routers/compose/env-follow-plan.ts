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

export function planEnvFollow(input: {
  file: Readonly<Record<string, string>>;
  /** Null when it was never recorded and cannot be told: then nothing that
   *  differs is assumed to be untouched. */
  base: Readonly<Record<string, string>> | null;
  rows: readonly EnvRow[];
}): EnvFollowPlan {
  const { file, base } = input;
  const rows = new Map(input.rows.map((row) => [row.key, row]));
  const plan: EnvFollowPlan = { set: [], remove: [], kept: [] };
  for (const key of new Set([...Object.keys(file), ...Object.keys(base ?? {})])) {
    const now = file[key];
    const before = base?.[key];
    const row = rows.get(key);
    // Nothing new from the file, or the service has it already.
    if ((base && now === before) || (row && !row.sealed && row.value === now)) continue;
    if (!row) {
      // Never in the file before: a new variable. Otherwise it was deleted
      // here, and a key the file dropped as well needs nothing.
      if (base && before === undefined && now !== undefined) plan.set.push({ key, value: now });
      else if (now !== undefined) plan.kept.push(key);
    } else if (!row.sealed && before !== undefined && row.value === before) {
      if (now === undefined) plan.remove.push(key);
      else plan.set.push({ key, value: now });
    } else {
      plan.kept.push(key);
    }
  }
  return plan;
}
