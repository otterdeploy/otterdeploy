/**
 * The writes behind {@link ServiceNetworkingCard}. Add a custom host,
 * generate the platform one, re-publish an already-populated but unexposed
 * service: plus the one invalidation set they all share.
 *
 * Split out of ./networking-card so that component stays about layout. The
 * invalidations matter more than they look: adding the first host and
 * removing the last flip `publicEnabled`, which the graph node, the panel
 * header, and the Protection card all read from their own caches.
 */

import type { ProjectId, ResourceId } from "@otterdeploy/shared/id";
import type { TFunction } from "i18next";

import { useMutation } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import { proxyRoutesCollection } from "@/features/projects/data/proxy-routes";
import { RESOURCE_COLLECTION_KEY } from "@/features/resources/data/resource";
import { SERVICE_DOMAINS_COLLECTION_KEY } from "@/features/resources/data/service-domains";
import { orpc, queryClient } from "@/shared/server/orpc";

type DomainRow = Awaited<ReturnType<typeof orpc.service.domains.list.call>>[number];

/** The list with `domain` in it: replaced in place when it is already there
 *  (by id), appended otherwise. Exported for the tests. */
export function withDomain<Row extends { id: string }>(rows: readonly Row[], domain: Row): Row[] {
  return rows.some((r) => r.id === domain.id)
    ? rows.map((r) => (r.id === domain.id ? domain : r))
    : [...rows, domain];
}

/** What the add toast says. The add answers before the proxy reload, so a
 *  servable host is not "live" yet: its row carries the reload, and the toast
 *  must not claim more than the row does. Exported for the tests. */
export function addedMessage(
  domain: Pick<DomainRow, "domain" | "status" | "edgeState">,
  t: TFunction,
): string {
  if (domain.status !== "live") return t("domains.addedNeedsDns", { domain: domain.domain });
  return domain.edgeState === "synced"
    ? t("domains.addedLive", { domain: domain.domain })
    : t("domains.addedApplying", { domain: domain.domain });
}

export function useServiceNetworking({
  input,
  onAdded,
}: {
  input: { projectId: ProjectId; resourceId: ResourceId };
  /** Closes the add form once the host is accepted. */
  onAdded: () => void;
}) {
  const { t } = useTranslation();
  const onSettled = async () => {
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: orpc.service.domains.list.queryKey({ input }),
      }),
      queryClient.invalidateQueries({ queryKey: SERVICE_DOMAINS_COLLECTION_KEY }),
      // The primary mirrors into the resource list (panel header, graph), and
      // adding/removing the last host flips `publicEnabled` with it.
      queryClient.invalidateQueries({ queryKey: RESOURCE_COLLECTION_KEY }),
      queryClient.invalidateQueries({ queryKey: orpc.service.get.queryKey({ input }) }),
      // The Protection card gates on this resource's proxy routes ("expose
      // first" copy), so it goes stale the moment the host set changes. It
      // reads the COLLECTION, whose cache key is namespaced (`["proxyRoutes",
      // …]`); invalidating the bare orpc key here would refresh an entry
      // nothing renders from.
      proxyRoutesCollection.utils.refetch(),
    ]);
  };

  /**
   * Put the host the server just accepted into the card's own list before
   * the toast says anything about it. The toast and the card used to read
   * different sources: the toast the mutation's answer, the card a list
   * that refetched afterwards, so "web.example.com is live" sat above "Not
   * reachable from the internet". Adding a host also turns public exposure
   * on server-side, so the service view says so too.
   */
  const showAccepted = (domain: DomainRow) => {
    queryClient.setQueryData(orpc.service.domains.list.queryKey({ input }), (rows) =>
      withDomain(rows ?? [], domain),
    );
    queryClient.setQueryData(orpc.service.get.queryKey({ input }), (service) =>
      service ? { ...service, publicEnabled: true } : service,
    );
  };

  const add = useMutation({
    ...orpc.service.domains.add.mutationOptions(),
    onSuccess: (domain) => {
      showAccepted(domain);
      onAdded();
      toast.success(addedMessage(domain, t));
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : "Failed to add domain"),
    onSettled,
  });

  const generate = useMutation({
    ...orpc.service.domains.generate.mutationOptions(),
    onSuccess: (domain) => {
      showAccepted(domain);
      toast.success(`Published on ${domain.domain}`);
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : "Failed to generate domain"),
    onSettled,
  });

  // Re-publishing hosts that already exist. Nothing in the card can reach that
  // state (removing the last host is the only way out of public) but a
  // service unexposed by the old toggle (or through the API) still has its
  // rows, and without this they'd sit disabled with no way back.
  const republish = useMutation({
    ...orpc.service.expose.mutationOptions(),
    onSuccess: () => toast.success("Public access restored"),
    onError: (err) => toast.error(err instanceof Error ? err.message : "Failed to publish"),
    onSettled,
  });

  return {
    onSettled,
    add: {
      run: (value: { domain: string; port: number | undefined }) =>
        add.mutate({ ...input, ...value }),
      pending: add.isPending,
      /** The host being added, while the add is in flight: the card lists it
       *  straight away instead of after the DNS check the add makes first. */
      domain: add.isPending ? (add.variables?.domain ?? null) : null,
    },
    generate: { run: () => generate.mutate(input), pending: generate.isPending },
    republish: {
      run: () => republish.mutate({ ...input, allowGeneratedDomain: true }),
      pending: republish.isPending,
    },
  };
}
