/**
 * Live `service.get` view + pause/resume actions for the service panel.
 *
 * The panel's `resource` prop comes from the polled resource-list collection,
 * which doesn't carry runtime status or the pause marker. This hook layers
 * the richer service view (runtime state, ports, healthcheck, pausedReplicas)
 * on top, polling on the same cadence family as the other panel collections.
 */

import { useMutation, useQuery } from "@tanstack/react-query";
import { toast } from "sonner";

import { RESOURCE_COLLECTION_KEY } from "@/features/resources/data/resource";
import { orpc, queryClient } from "@/shared/server/orpc";

import type { PauseControl } from "./panel-parts";

import { isServicePaused } from "./service-status";

export type LiveServiceView = Awaited<ReturnType<typeof orpc.service.get.call>>;

export function useLiveService({
  projectId,
  resourceId,
  enabled,
}: {
  projectId: string;
  resourceId: string;
  enabled: boolean;
}): LiveServiceView | undefined {
  const query = useQuery({
    ...orpc.service.get.queryOptions({
      input: { projectId, resourceId },
    }),
    enabled,
    // Runtime status/pause can change under us (webhooks, other operators).
    // The project event stream invalidates this exact query on every resource
    // event (see use-project-events), so the poll is only a dead-stream
    // backstop.
    refetchInterval: 60_000,
  });
  return query.data;
}

/**
 * Pause/resume mutations shaped as the header's {@link PauseControl}.
 * Returns null until the live view is loaded. The header renders no
 * pause button on guessed state.
 */
export function usePauseControl({
  projectId,
  resourceId,
  service,
}: {
  projectId: string;
  resourceId: string;
  service: LiveServiceView | undefined;
}): PauseControl | null {
  const invalidate = async () => {
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: orpc.service.get.queryKey({
          input: { projectId, resourceId },
        }),
      }),
      // The graph node + panel prop read replicas/status from the resource
      // collection: refresh it now instead of waiting for the 5s poll.
      queryClient.invalidateQueries({ queryKey: RESOURCE_COLLECTION_KEY }),
    ]);
  };

  // One id per click. A browser resends a request whose connection dropped
  // before the answer came; the server knows it by this id and does not pause
  // a service again that was resumed since.
  const thisClick = () => ({ projectId, resourceId, actionId: crypto.randomUUID() });

  const resumeMut = useMutation({
    ...orpc.service.resume.mutationOptions(),
    onSuccess: () => toast.success("Service resuming"),
    onError: (err) => toast.error(err instanceof Error ? err.message : "Failed to resume service"),
    onSettled: invalidate,
  });

  const pauseMut = useMutation({
    ...orpc.service.pause.mutationOptions(),
    // Reversible, so no confirm before it: the toast carries the way back
    // (typed confirm for data loss, a dialog for access loss, an undo for
    // a reversible change).
    onSuccess: () =>
      toast.success("Service paused. Replicas scaled to zero.", {
        action: { label: "Undo", onClick: () => resumeMut.mutate(thisClick()) },
      }),
    onError: (err) => toast.error(err instanceof Error ? err.message : "Failed to pause service"),
    onSettled: invalidate,
  });

  if (!service) return null;

  return {
    paused: isServicePaused(service),
    onPause: () => pauseMut.mutate(thisClick()),
    onResume: () => resumeMut.mutate(thisClick()),
    busy: pauseMut.isPending || resumeMut.isPending,
  };
}
