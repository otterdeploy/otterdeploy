import { toast } from "sonner";

/** What a toast holds. The deploy log has all of them. */
const SHOWN = 3;

/** Say that a stack is redeploying, and what the redeploy leaves as it is
 *  although the compose file says otherwise. */
export function announceStackRedeploy(title: string, warnings: readonly string[] = []): void {
  if (warnings.length === 0) {
    toast.success(title, { description: "Track progress in the Deployments tab." });
    return;
  }
  // Longer than a success: it names something the operator may have to do.
  const lines = warnings.slice(0, SHOWN);
  const left = warnings.length - lines.length;
  if (left > 0) lines.push(`${left} more in the deploy log.`);
  toast.warning(title, {
    description: lines.join("\n"),
    // One warning per line, and room for a path that has no spaces in it.
    descriptionClassName: "whitespace-pre-line break-words",
    duration: 20_000,
  });
}
