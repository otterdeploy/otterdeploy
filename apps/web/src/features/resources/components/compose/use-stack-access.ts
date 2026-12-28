/** Allowing a stack the Docker socket or a Linux capability, and taking it
 *  back: an installation administrator's call, which the server checks too. */
import type { StackGrants } from "@otterdeploy/api/stack/compose/grants";

import { useMutation } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import { client, orpc, queryClient } from "@/shared/server/orpc";

import type { StackAccess } from "./stack-file-notices";

export function useStackAccess(
  ref: { projectId: string; resourceId: string },
  held: StackGrants,
): StackAccess["change"] {
  const { t } = useTranslation();
  const isInstallAdmin = useRouteContext({ from: "/_app", select: (c) => c.isInstallAdmin });

  const { mutate, isPending } = useMutation({
    mutationFn: async ({ from, to }: { from: StackGrants; to: StackGrants; undo?: boolean }) => {
      if (from.dockerSocket !== to.dockerSocket) {
        await client.compose.setDockerSocketGrant({ ...ref, granted: to.dockerSocket });
      }
      if (from.capabilities.join() !== to.capabilities.join()) {
        await client.compose.setCapabilityGrant({ ...ref, capabilities: [...to.capabilities] });
      }
    },
    onSuccess: (_, { from, to, undo }) => {
      if (undo) return;
      toast(t("resources.composeFile.accessChanged"), {
        action: {
          label: t("resources.composeFile.undo"),
          onClick: () => mutate({ from: to, to: from, undo: true }),
        },
      });
    },
    onError: (err) =>
      toast.error(t("resources.composeFile.accessFailed"), { description: err.message }),
    // Also after a failure: the first of the two may have gone through.
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: orpc.compose.get.queryKey({ input: ref }) }),
  });

  if (!isInstallAdmin) return undefined;
  return { pending: isPending, run: (to) => mutate({ from: held, to }) };
}
