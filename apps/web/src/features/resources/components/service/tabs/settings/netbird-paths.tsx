import { useId, useState } from "react";

import {
  netbirdDomain,
  publicMethods,
  publicRoutesSchema,
  type PublicRoute,
} from "@otterdeploy/shared/netbird-routes";

import { Button } from "@/shared/components/ui/button";
import { Input } from "@/shared/components/ui/input";

interface DraftPath {
  path: string;
  methods: PublicRoute["methods"];
  ips: string;
}
export interface PathConfig {
  domain?: string;
  publicRoutes?: PublicRoute[];
}

export function parsePaths(paths: DraftPath[]) {
  return publicRoutesSchema.safeParse(
    paths.map(({ path, methods, ips }) => ({
      path,
      methods,
      allowedIps: ips.trim()
        ? ips
            .trim()
            .split(/[\s,]+/)
            .filter(Boolean)
        : undefined,
    })),
  );
}

export function NetBirdHostname({
  suffix,
  value,
  change,
}: {
  suffix: string;
  value: string;
  change: (value: string) => void;
}) {
  return (
    <label className="grid gap-1">
      Hostname
      <Input
        value={value}
        placeholder={"app." + suffix}
        autoCapitalize="none"
        spellCheck={false}
        onChange={(event) => change(event.target.value.trim().toLowerCase())}
      />
      <span className="text-muted-foreground">
        Use a verified name under {suffix} or leave blank for a random private address. The hostname
        stays fixed until withdrawal.
      </span>
    </label>
  );
}

interface Props extends PathConfig {
  suffix: string;
  staged?: boolean;
  disabled: boolean;
  onSave: (config: PathConfig) => void;
}

export function NetBirdPaths({
  domain,
  publicRoutes = [],
  suffix,
  staged,
  disabled,
  onSave,
}: Props) {
  const id = useId();
  const [name, setName] = useState(domain ?? "");
  const [paths, setPaths] = useState<DraftPath[]>(() =>
    publicRoutes.map((r) => ({
      path: r.path,
      methods: r.methods,
      ips: r.allowedIps?.join(", ") ?? "",
    })),
  );
  const parsed = parsePaths(paths);
  const invalidDomain = invalidHostname(name, suffix, paths);
  const changed =
    name !== (domain ?? "") ||
    !parsed.success ||
    JSON.stringify(parsed.data) !== JSON.stringify(publicRoutes);
  const update = (index: number, patch: Partial<DraftPath>) =>
    setPaths((rows) => rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  return (
    <fieldset className="grid min-w-0 gap-3 border-t border-border/40 pt-3" disabled={disabled}>
      {staged && <NetBirdHostname suffix={suffix} value={name} change={setName} />}
      <div className="grid gap-1">
        <h4 className="font-medium">Public paths {paths.length > 0 && "· " + paths.length}</h4>
        <p className="text-muted-foreground">
          Approved NetBird devices can reach the whole app. The public gateway returns 404 for every
          request outside these rules.
        </p>
      </div>
      {paths.map((row, i) => (
        <fieldset key={i} className="grid min-w-0 gap-2 rounded-md p-3 ring-1 ring-foreground/10">
          <div className="flex items-center justify-between gap-2">
            <label className="grid grow gap-1">
              Path {i + 1}
              <Input
                value={row.path}
                placeholder="/auth/callback"
                spellCheck={false}
                className="font-mono"
                onChange={(e) => update(i, { path: e.target.value })}
              />
            </label>
            <Button
              type="button"
              className="self-end"
              variant="ghost"
              size="sm"
              aria-label={"Remove path " + (i + 1)}
              onClick={() => setPaths((rows) => rows.filter((_, index) => index !== i))}
            >
              Remove
            </Button>
          </div>
          <div className="flex flex-wrap gap-x-3 gap-y-1">
            {publicMethods.map((method) => (
              <label key={method} className="flex items-center gap-1 font-mono text-xs">
                <input
                  type="checkbox"
                  checked={row.methods.includes(method)}
                  onChange={(e) =>
                    update(i, {
                      methods: e.target.checked
                        ? [...row.methods, method]
                        : row.methods.filter((m) => m !== method),
                    })
                  }
                />
                {method}
              </label>
            ))}
          </div>
          <label htmlFor={id + "-ip-" + i} className="grid gap-1">
            Allowed IPs or CIDRs
            <Input
              id={id + "-ip-" + i}
              value={row.ips}
              placeholder="Any IP"
              spellCheck={false}
              className="font-mono"
              onChange={(e) => update(i, { ips: e.target.value })}
            />
          </label>
        </fieldset>
      ))}
      {paths.length > 0 && (
        <p className="text-muted-foreground">
          Paths match exactly. Use <code>/hooks/*</code> for descendants. Separate IPs with commas.
          A blank list allows any source. Point public DNS or the tunnel at OtterDeploy’s HTTPS
          gateway and verify access off VPN.
        </p>
      )}
      {invalidDomain && (
        <p role="alert">Enter a hostname directly under {suffix} for public paths.</p>
      )}
      {!parsed.success && <p role="alert">{pathError(parsed.error.issues[0])}</p>}
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={paths.length >= 32}
          onClick={() => setPaths((rows) => [...rows, { path: "", methods: [], ips: "" }])}
        >
          Add public path
        </Button>
        {changed && (
          <Button
            type="button"
            size="sm"
            disabled={invalidDomain || !parsed.success}
            onClick={() => {
              if (parsed.success) onSave({ domain: name || undefined, publicRoutes: parsed.data });
            }}
          >
            {staged
              ? "Stage access"
              : paths.length
                ? "Save public paths"
                : "Remove all public paths"}
          </Button>
        )}
      </div>
    </fieldset>
  );
}

function invalidHostname(name: string, suffix: string, paths: DraftPath[]) {
  return name
    ? !netbirdDomain.safeParse(name).success || name.slice(name.indexOf(".") + 1) !== suffix
    : paths.length > 0;
}

function pathError(issue?: { path: PropertyKey[]; message: string }) {
  if (issue?.path.includes("methods")) return "Choose at least one HTTP method for each path.";
  if (issue?.path.includes("allowedIps")) return "Enter valid IPv4 or IPv6 addresses or CIDRs.";
  return issue?.message ?? "Review the public paths.";
}
