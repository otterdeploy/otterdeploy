/** Compose byte sizes: `512m`, `1gb`, `1.5g`, or a plain number of bytes. */

const UNIT = { "": 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 } as const;

const isUnit = (unit: string): unit is keyof typeof UNIT => Object.hasOwn(UNIT, unit);

export function parseBytes(v: unknown): number | undefined {
  if (typeof v === "number") return v;
  if (typeof v !== "string") return undefined;
  const [, amount, suffix = ""] = /^(\d+(?:\.\d+)?)\s*([kmg])?b?$/i.exec(v.trim()) ?? [];
  const unit = suffix.toLowerCase();
  if (amount === undefined || !isUnit(unit)) return undefined;
  return Math.round(parseFloat(amount) * UNIT[unit]);
}
