import { useRef, useState } from "react";

import { useMutation } from "@tanstack/react-query";

import { Alert, AlertDescription } from "@/shared/components/ui/alert";
import { Field, FieldLabel } from "@/shared/components/ui/field";
import { Input } from "@/shared/components/ui/input";
import { orpc, queryClient } from "@/shared/server/orpc";

import { AskFooter, GuideShell } from "../guide-shell";
import { PaneTable, Said, Skel, answerCell, questionCell, sourceCell } from "../parts";
import { useGuide, type DnsView } from "../use-guide";
import { RecordCard, WildcardPill, wildcardLine } from "./dns-record";

// The server is the source of truth for FQDN rules; this only stops the obvious
// (a scheme, a path, spaces) before a round trip.
const HOSTNAME = /^(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))+$/i;

function fallbackText(dns: DnsView | null): string {
  if (!dns) return "An address on this install";
  if (dns.publishing.onServerIp) return "Services get an sslip.io address on this server's IP";
  return `Services use ${dns.publishing.suffix}`;
}

function DomainPane({ dns }: { dns: DnsView | null }) {
  const saved = dns?.baseDomain ?? null;
  const found = dns?.wildcard?.state === "pointing-here";
  return (
    <PaneTable
      title="Domain"
      sub={saved ? (found ? "record found" : "record not found yet") : "none yet"}
      columns={[
        { label: "Field", className: "w-[30%]" },
        { label: "Value" },
        { label: "Source", className: "w-[24%]", mobile: false },
      ]}
    >
      <tr>
        <td className={questionCell}>Base domain</td>
        <td className={answerCell}>
          {saved ? <span className="font-mono text-[12.5px]">{saved}</span> : <Skel width="40%" />}
        </td>
        <td className={sourceCell}>{saved ? "your answer" : ""}</td>
      </tr>
      <tr>
        <td className={questionCell}>Wildcard record</td>
        <td className={answerCell}>
          {saved ? (
            <span className="font-mono text-[12.5px]">*.{saved}</span>
          ) : (
            <Skel width="60%" />
          )}
        </td>
        <td className={sourceCell}>
          <WildcardPill dns={dns} />
        </td>
      </tr>
      <tr>
        <td className={questionCell}>Without a domain</td>
        <td className={questionCell}>{fallbackText(dns)}</td>
        <td className={sourceCell}>this install</td>
      </tr>
      <tr>
        <td className={questionCell}>HTTPS</td>
        <td className={answerCell}>
          {dns?.publishing.certificate === "self-signed"
            ? "Self-signed until a domain is set"
            : "Let's Encrypt, per service"}
        </td>
        <td className={sourceCell}>on first deploy</td>
      </tr>
    </PaneTable>
  );
}

export function DomainPage() {
  const { org, dns, dnsChecking, next, update } = useGuide();
  const saved = dns?.baseDomain ?? "";
  const [value, setValue] = useState<string | null>(null);
  const domain = (value ?? saved).trim().toLowerCase();
  const valid = HOSTNAME.test(domain);

  // Saving is quick; the DNS check after it can take long when nothing
  // resolves yet, so it refreshes in the background and never blocks Continue.
  // What this page last wrote: the DNS view that reports the saved domain can
  // lag a slow check, and Continue must not write the same value twice.
  const written = useRef<string | null>(null);
  const save = useMutation({
    mutationKey: ["onboarding", "setBaseDomain"],
    mutationFn: async () => {
      if (!org || domain === saved || domain === written.current) return;
      await orpc.organization.setBaseDomain.call({ organizationId: org.id, baseDomain: domain });
      written.current = domain;
    },
    onSuccess: () =>
      void queryClient.invalidateQueries({ queryKey: orpc.organization.checkBaseDomainDns.key() }),
  });
  const checking = save.isPending || (dnsChecking && domain === saved);
  const line = domain === saved && !checking ? wildcardLine(dns) : null;

  return (
    <GuideShell
      ask={
        <>
          {save.error ? (
            <Alert variant="destructive">
              <AlertDescription>{save.error.message}</AlertDescription>
            </Alert>
          ) : null}
          <Field>
            <FieldLabel htmlFor="base-domain">Base domain</FieldLabel>
            <Input
              id="base-domain"
              autoFocus
              autoComplete="off"
              spellCheck={false}
              className="h-11 font-mono text-[15px]"
              placeholder="acme.com"
              value={value ?? saved}
              onChange={(e) =>
                setValue(e.target.value.replace(/^https?:\/\//, "").replace(/\/.*$/, ""))
              }
            />
          </Field>
          <RecordCard
            dns={dns}
            domain={domain}
            valid={valid}
            checking={checking}
            onCheck={() => save.mutate()}
          />
          {checking ? <Said tone="busy">Checking DNS…</Said> : null}
          {line ? <Said tone={line.tone}>{line.text}</Said> : null}
        </>
      }
      footer={
        <AskFooter
          primary={{
            label: "Continue",
            disabled: !valid,
            pending: save.isPending,
            onClick: async () => {
              await save.mutateAsync();
              update((s) => ({ ...s, domainSkipped: false }));
              next();
            },
          }}
          link={{
            label: "No domain yet",
            onClick: () => {
              update((s) => ({ ...s, domainSkipped: true }));
              next();
            },
          }}
        />
      }
      pane={<DomainPane dns={dns} />}
    />
  );
}
