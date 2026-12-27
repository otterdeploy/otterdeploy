/**
 * Custom hostnames for one status page. The hostname is stored now; DNS
 * verification and TLS are the serving monitor's job and do not exist yet,
 * which the one "Coming soon" on this section says.
 */
import { customDomainSchema } from "@otterdeploy/shared/monitoring";

import { orpc } from "@/shared/server/orpc";

import type { StatusPageDetail } from "./status-page-editor";

import { ComingSoon } from "./coming-soon";
import { invalidateStatusPages } from "./data/monitoring";
import { InlineAdd } from "./inline-add";
import { attempt, report } from "./persist";
import { RowActions } from "./row-actions";

export function DomainsSection({ page }: { page: StatusPageDetail }) {
  const add = async (hostname: string) => {
    const added = await attempt(
      () => orpc.monitoring.statusPages.domains.add.call({ statusPageId: page.id, hostname }),
      "Could not add the hostname.",
    );
    if (added.isOk()) void invalidateStatusPages();
    return added;
  };

  const remove = (domain: StatusPageDetail["domains"][number]) =>
    report(
      orpc.monitoring.statusPages.domains.remove
        .call({ id: domain.id })
        .then(() => invalidateStatusPages()),
      { success: `Removed ${domain.hostname}`, failure: "Could not remove the hostname." },
    );

  return (
    <section className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-sm font-medium">Custom domains</h2>
        <ComingSoon label="DNS verification and TLS" />
      </div>
      {page.domains.length > 0 ? (
        <ul className="divide-y divide-border/60 overflow-hidden rounded-lg ring-1 ring-foreground/10">
          {page.domains.map((domain) => (
            <li key={domain.id} className="flex items-center gap-3 px-3 py-2">
              <span className="flex-1 font-mono text-sm">{domain.hostname}</span>
              <RowActions
                label={domain.hostname}
                onRemove={() => void remove(domain)}
                removeDescription="Removes the hostname from this page."
              />
            </li>
          ))}
        </ul>
      ) : null}
      <InlineAdd
        label="Hostname"
        placeholder="status.example.com"
        valueSchema={customDomainSchema}
        mono
        onAdd={add}
      />
    </section>
  );
}
