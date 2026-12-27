/**
 * Whether the viewer holds `statusPage:publish` / `statusPage:subscribers`.
 *
 * Both are admin/owner only (packages/auth/src/permissions.ts), so the UI
 * decides from the viewer's org role, the same way the SSH keys page does. The
 * server re-checks on every call; this only keeps the publish button and the
 * subscriber list from rendering for someone who would be refused, which
 * would read as a broken page rather than a boundary.
 */
import { useLoaderData, useRouteContext } from "@tanstack/react-router";

import { useMembers } from "@/features/team/data/use-team";

export function useCanPublish(): boolean {
  const { organization } = useLoaderData({ from: "/_app/$orgSlug" });
  const { user } = useRouteContext({ from: "/_app" });
  const members = useMembers(organization.id);
  const role = members.data?.find((m) => m.userId === user.id)?.role;
  return role === "owner" || role === "admin";
}
