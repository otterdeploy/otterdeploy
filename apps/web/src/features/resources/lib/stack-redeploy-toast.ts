import { toast } from "sonner";

/** Say that a stack is redeploying, and what the redeploy leaves as it is
 *  although the compose file says otherwise. */
export function announceStackRedeploy(title: string, warnings: readonly string[] = []): void {
  if (warnings.length === 0) {
    toast.success(title, { description: "Track progress in the Deployments tab." });
    return;
  }
  // Longer than a success: it names something the operator may have to do.
  toast.warning(title, { description: warnings.join(" "), duration: 20_000 });
}
