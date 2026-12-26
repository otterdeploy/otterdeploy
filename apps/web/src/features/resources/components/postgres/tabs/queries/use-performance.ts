/**
 * React-Query layer over `database.performance.*`.
 *
 * A managed database is reachable only through the caller's workbench
 * session, so the tab opens one on mount (`usePerformanceSession`) and every
 * read is gated on it. The session is NOT closed on unmount: the Data tab may
 * share it (it stays mounted across tab switches), and `closeSession` tears a
 * session down for every consumer. The server's idle reaper closes it.
 *
 * Cadences: activity is a live list (3 s); statements and the overview are
 * cumulative counters that move slowly (15 s); health scans indexes (60 s).
 */
import { useEffect } from "react";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { orpc } from "@/shared/server/orpc";

import { errMessage } from "../data/use-data-studio-sql";

type SessionPhase = "connecting" | "connected" | "error";

export function usePerformanceSession(resourceId: string) {
  const open = useMutation(orpc.data.openSession.mutationOptions());
  const { mutate } = open;
  useEffect(() => {
    mutate({ target: { kind: "resource", resourceId } });
  }, [resourceId, mutate]);

  const phase: SessionPhase = open.isSuccess ? "connected" : open.isError ? "error" : "connecting";
  return {
    phase,
    reason: open.error ? errMessage(open.error) : null,
    retry: () => mutate({ target: { kind: "resource", resourceId } }),
  };
}

const input = (resourceId: string) => ({ input: { resourceId } });

export function usePerformanceStatus(resourceId: string, enabled: boolean) {
  return useQuery({
    ...orpc.database.performance.status.queryOptions(input(resourceId)),
    enabled,
    refetchInterval: 30_000,
  });
}

export function usePerformanceOverview(resourceId: string, enabled: boolean) {
  return useQuery({
    ...orpc.database.performance.overview.queryOptions(input(resourceId)),
    enabled,
    refetchInterval: 15_000,
    placeholderData: (prev) => prev,
  });
}

export function usePerformanceStatements(resourceId: string, enabled: boolean) {
  return useQuery({
    ...orpc.database.performance.statements.queryOptions({ input: { resourceId, limit: 200 } }),
    enabled,
    refetchInterval: 15_000,
    placeholderData: (prev) => prev,
  });
}

export function usePerformanceActivity(resourceId: string, enabled: boolean) {
  return useQuery({
    ...orpc.database.performance.activity.queryOptions(input(resourceId)),
    enabled,
    refetchInterval: 3_000,
    placeholderData: (prev) => prev,
  });
}

export function usePerformanceHealth(resourceId: string, enabled: boolean) {
  return useQuery({
    ...orpc.database.performance.health.queryOptions(input(resourceId)),
    enabled,
    refetchInterval: 60_000,
    placeholderData: (prev) => prev,
  });
}

/** Every performance read for this database, for invalidation after a control. */
function usePerformanceInvalidate() {
  const queryClient = useQueryClient();
  return () => queryClient.invalidateQueries({ queryKey: orpc.database.performance.key() });
}

export function useEnablePerformance() {
  const invalidate = usePerformanceInvalidate();
  return useMutation({
    ...orpc.database.performance.enable.mutationOptions(),
    onSuccess: (result) => {
      toast.success(
        result.restarted ? "Restarting to load pg_stat_statements" : "Query statistics enabled",
        result.restarted
          ? {
              description:
                "Track progress in the Deployments tab; statistics start after the restart.",
            }
          : undefined,
      );
      void invalidate();
    },
    onError: (error) => toast.error(errMessage(error)),
  });
}

export function useResetStatements() {
  const invalidate = usePerformanceInvalidate();
  return useMutation({
    ...orpc.database.performance.resetStatements.mutationOptions(),
    onSuccess: () => {
      toast.success("Statement statistics reset");
      void invalidate();
    },
    onError: (error) => toast.error(errMessage(error)),
  });
}

export function useCancelBackend() {
  const invalidate = usePerformanceInvalidate();
  return useMutation({
    ...orpc.database.performance.cancelBackend.mutationOptions(),
    onSuccess: (_result, variables) => {
      toast.success(
        variables.terminate
          ? `Session ${variables.pid} terminated`
          : `Statement on ${variables.pid} cancelled`,
      );
      void invalidate();
    },
    onError: (error) => toast.error(errMessage(error)),
  });
}
