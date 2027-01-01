/**
 * How git logs in to a connected GitLab.
 *
 * The token travels in the environment of the one git process that needs it,
 * as configuration git reads from `GIT_CONFIG_*`. So it is never part of the
 * clone URL, and with that not in the process arguments, not in the command
 * line the build log echoes, and not in the `.git/config` that stays behind in
 * the work tree and would be copied into the image by a `COPY . .`.
 *
 * The header is set for this host alone, redirects are off, and git is told
 * the address to dial, because the outbound policy checked that one. Pure: see
 * ./gitlab-clone.ts for the connection and the check.
 */

export interface GitAccess {
  /** Added to the environment of `git clone` / `git fetch`, nothing else's. */
  env: Record<string, string>;
  /** Every form the token takes in there, to mask in logs. */
  secrets: string[];
}

export function gitAccessFor(
  { host, token }: { host: string; token: string },
  address: string,
): GitAccess {
  const basic = Buffer.from(`oauth2:${token}`).toString("base64");
  const port = new URL(`https://${host}`).port || "443";
  const name = new URL(`https://${host}`).hostname;
  const dial = address.includes(":") ? `[${address}]` : address;
  const settings: Array<[key: string, value: string]> = [
    [`http.https://${host}/.extraHeader`, `Authorization: Basic ${basic}`],
    ["http.followRedirects", "false"],
    ["http.curloptResolve", `${name}:${port}:${dial}`],
    // No helper may offer another login, or keep this one.
    ["credential.helper", ""],
  ];
  return {
    env: {
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_COUNT: String(settings.length),
      ...Object.fromEntries(
        settings.flatMap(([key, value], i) => [
          [`GIT_CONFIG_KEY_${i}`, key],
          [`GIT_CONFIG_VALUE_${i}`, value],
        ]),
      ),
    },
    secrets: [token, basic],
  };
}
