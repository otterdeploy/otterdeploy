import { Temporal } from "@otterdeploy/shared/temporal";

/** Days before the end when a token's expiry becomes a warning: enough to
 *  make a new one without a deploy failing first. */
const SOON_DAYS = 14;

export interface TokenExpiry {
  label: string;
  tone: "expired" | "soon" | "later";
}

/** What to say about a token that stops working on `expiresOn` (`YYYY-MM-DD`).
 *  GitLab ends it at midnight UTC when that day begins. */
export function tokenExpiry(
  expiresOn: string | null,
  today: Temporal.PlainDate = Temporal.Now.plainDateISO("UTC"),
): TokenExpiry | null {
  if (!expiresOn) return null;
  const days = today.until(Temporal.PlainDate.from(expiresOn)).days;
  if (days <= 0) return { label: `token expired ${expiresOn}`, tone: "expired" };
  return { label: `token expires ${expiresOn}`, tone: days <= SOON_DAYS ? "soon" : "later" };
}
