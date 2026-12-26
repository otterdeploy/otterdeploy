/**
 * Number formatting for finding text. Findings are sentences an operator
 * reads, so the units are spelled the way the tab spells them.
 */
export const MB = 1_048_576;
export const SMALL_INDEX = 64 * 1024;
export const fmtBytes = (b: number): string =>
  b >= MB ? `${(b / MB).toFixed(b >= 10 * MB ? 0 : 1)} MB` : `${Math.round(b / 1024)} KB`;
export const fmtNum = (n: number): string =>
  n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e4 ? `${Math.round(n / 1e3)}k` : `${Math.round(n)}`;
export const fmtMs = (ms: number): string =>
  ms >= 1000
    ? `${(ms / 1000).toFixed(2)} s`
    : ms >= 1
      ? `${ms.toFixed(1)} ms`
      : `${Math.round(ms * 1000)} µs`;
export const short = (q: string, n = 90): string => {
  const s = q.replace(/\s+/g, " ").trim();
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
};
