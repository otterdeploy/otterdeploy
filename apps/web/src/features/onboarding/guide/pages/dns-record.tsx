/** The wildcard record to add, with copy buttons and its DNS state. */
import { useState } from "react";

import { Copy01Icon, RefreshIcon, Tick02Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";

import { Button } from "@/shared/components/ui/button";
import { Spinner } from "@/shared/components/ui/spinner";
import { cn } from "@/shared/lib/utils";

import { Pill } from "../parts";
import { type DnsView } from "../use-guide";

function CopyButton({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      variant="ghost"
      size="icon-xs"
      aria-label={`Copy ${label}`}
      title="Copy"
      onClick={async () => {
        await navigator.clipboard.writeText(value);
        setCopied(true);
        setTimeout(() => setCopied(false), 1200);
      }}
    >
      <HugeiconsIcon icon={copied ? Tick02Icon : Copy01Icon} strokeWidth={1.8} />
    </Button>
  );
}

export function wildcardLine(
  dns: DnsView | null,
): { tone: "ok" | "warn" | "info"; text: string } | null {
  const w = dns?.wildcard;
  if (!dns?.baseDomain || !w) return null;
  const domain = dns.baseDomain;
  switch (w.state) {
    case "pointing-here":
      return { tone: "ok", text: `Found. *.${domain} points at this server.` };
    case "pointing-elsewhere": {
      const where = w.addresses.join(", ") || "another address";
      const proxy = w.proxied ? " It looks proxied; HTTPS certificates need it unproxied." : "";
      return { tone: "warn", text: `*.${domain} points at ${where}, not this server.${proxy}` };
    }
    case "not-resolving":
      return {
        tone: "warn",
        text: "No record yet. Continue anyway; DNS can take a few minutes and the check keeps running in Settings.",
      };
    default:
      return { tone: "info", text: "Could not check DNS right now." };
  }
}

/** The A record to add, as the server reports it. The address is hidden from
 *  callers who may not see it; the record still names what to point at. */
function recordOf(dns: DnsView | null) {
  const wildcard = dns?.records.find((r) => r.purpose === "wildcard");
  const copyValue = wildcard?.value ?? dns?.serverIp ?? null;
  return {
    name: wildcard?.relativeName ?? "*",
    value: copyValue ?? (dns?.serverIpHidden ? "this server's address" : "…"),
    copyValue,
  };
}

export function RecordCard(props: {
  dns: DnsView | null;
  domain: string;
  valid: boolean;
  checking: boolean;
  onCheck: () => void;
}) {
  const record = recordOf(props.dns);
  const cells: [string, string, string | null][] = [
    ["Type", "A", null],
    ["Name", record.name, record.name],
    ["Value", record.value, record.copyValue],
  ];
  return (
    <div className={cn("rounded-[10px] ring-1 ring-border", !props.valid && "opacity-55")}>
      <div className="px-3 py-2.5 text-[12.5px] font-medium text-muted-foreground">
        Add at your DNS provider
      </div>
      <div className="grid grid-cols-[64px_1fr_1fr] border-t border-border">
        {cells.map(([label, shown, copy]) => (
          <div
            key={label}
            className="relative flex min-w-0 flex-col gap-0.5 border-l border-border px-3 py-2 first:border-l-0"
          >
            <span className="text-[11.5px] text-muted-foreground">{label}</span>
            <span className="truncate pr-6 font-mono text-[13px]">{shown}</span>
            {copy ? (
              <span className="absolute right-1 bottom-1">
                <CopyButton value={copy} label={label} />
              </span>
            ) : null}
          </div>
        ))}
      </div>
      <div className="flex items-center justify-between gap-3 border-t border-border px-3 py-2 text-[12.5px] text-muted-foreground">
        <span>
          One record covers every service, e.g.{" "}
          <span className="font-mono text-foreground">web-shop.{props.domain || "acme.com"}</span>
        </span>
        <Button
          variant="outline"
          size="sm"
          disabled={!props.valid || props.checking}
          onClick={props.onCheck}
        >
          {props.checking ? <Spinner /> : <HugeiconsIcon icon={RefreshIcon} strokeWidth={1.8} />}
          Check
        </Button>
      </div>
    </div>
  );
}

export function WildcardPill({ dns }: { dns: DnsView | null }) {
  if (!dns?.baseDomain || !dns.wildcard) return null;
  return dns.wildcard.state === "pointing-here" ? (
    <Pill tone="ok">found</Pill>
  ) : (
    <Pill tone="warn">not yet</Pill>
  );
}
