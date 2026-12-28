/** Longest list of names a refusal spells out; a service can export hundreds. */
const MAX_LISTED_EXPORTS = 25;

/** "It exports A, B and C." Names only: the values may be secrets. */
export function describeExports(names: readonly string[]): string {
  if (names.length === 0) return "It exports nothing.";
  const listed = names.toSorted().slice(0, MAX_LISTED_EXPORTS);
  const more = names.length - listed.length;
  return `It exports: ${listed.join(", ")}${more > 0 ? ` and ${more} more` : ""}.`;
}
