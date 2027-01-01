/**
 * The GitLab card and its dialog, rendered: what an administrator is offered,
 * and that the access token never leaves its input on the way to the server.
 */
import type { ReactNode } from "react";

import { idSchema } from "@otterdeploy/shared/id";
import { Temporal } from "@otterdeploy/shared/temporal";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { renderEnglish } from "@/shared/test/english";

import type { ProviderView } from "./shared";

const state = vi.hoisted((): { isInstallAdmin: boolean; error: Error | null } => ({
  isInstallAdmin: false,
  error: null,
}));
vi.mock("@/shared/server/orpc", () => ({
  orpc: {
    git: {
      connectGitlab: { call: vi.fn() },
      disconnect: { mutationOptions: () => ({}) },
      refreshRepos: { mutationOptions: () => ({}) },
    },
  },
  queryClient: {},
}));
vi.mock("@tanstack/react-query", () => ({
  useMutation: () => ({
    isPending: false,
    isError: state.error !== null,
    error: state.error,
    mutate: vi.fn(),
  }),
}));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => <a href="/">{children}</a>,
  useParams: () => ({ orgSlug: "acme" }),
  useRouteContext: () => state.isInstallAdmin,
}));
// Portals render nothing on the server: show what is inside instead.
vi.mock("@/shared/components/ui/dialog", () => {
  const inside = ({ children }: { children: ReactNode }) => <div>{children}</div>;
  return {
    Dialog: ({ open, children }: { open: boolean; children: ReactNode }) =>
      open ? <div>{children}</div> : null,
    DialogContent: inside,
    DialogHeader: inside,
    DialogTitle: inside,
  };
});

const { ConnectedGitlabCard } = await import("./gitlab-card");
const { GitlabDialog } = await import("./gitlab-dialog");

const dialog = (target: Parameters<typeof GitlabDialog>[0]["target"]) =>
  renderEnglish(<GitlabDialog target={target} onClose={() => undefined} />);

beforeEach(() => void Object.assign(state, { isInstallAdmin: false, error: null }));

describe("the connect dialog", () => {
  it("asks for the address and a token, and names the scopes it needs", () => {
    const html = dialog({});
    expect(html).toContain("GitLab address");
    expect(html).toContain('type="password"');
    expect(html).toContain("read_api");
    expect(html).toContain("read_repository");
  });

  it("offers the private network only to an installation administrator", () => {
    expect(dialog({})).not.toContain("private network");
    state.isInstallAdmin = true;
    expect(dialog({})).toContain("private network");
  });

  it("keeps the address of a connected GitLab when a token is replaced", () => {
    const replace = { installationId: "gti_1", accountLogin: "acme/app" };
    const html = dialog({ host: "git.example.com", replace });
    expect(html).toContain("New access token for acme/app");
    expect(html).toMatch(/<input[^>]*disabled=""[^>]*value="https:\/\/git\.example\.com"/);
  });

  it("shows the server's reason in the form", () => {
    state.error = new Error("The GitLab access token has expired.");
    expect(dialog({})).toContain("The GitLab access token has expired.");
  });
});

describe("the connected card", () => {
  const provider = (over: Partial<ProviderView["installations"][number]>): ProviderView => ({
    id: idSchema.gitProvider.parse("gitp_1"),
    kind: "gitlab",
    displayName: "GitLab (git.example.com)",
    host: "git.example.com",
    createdAt: new Date(0),
    installations: [
      {
        id: idSchema.gitInstallation.parse("giti_1"),
        providerId: idSchema.gitProvider.parse("gitp_1"),
        installationId: "gitlab:1",
        accountLogin: "acme/tools",
        accountType: "organization",
        accountAvatarUrl: null,
        repoSelection: "all",
        suspendedAt: null,
        revokedAt: null,
        createdAt: new Date(0),
        repoCount: 3,
        tokenExpiresOn: null,
        ...over,
      },
    ],
  });

  it("shows what the token reaches and when it ends", () => {
    const soon = Temporal.Now.plainDateISO("UTC").add({ days: 3 }).toString();
    const html = renderEnglish(
      <ConnectedGitlabCard provider={provider({ tokenExpiresOn: soon })} />,
    );
    expect(html).toContain("acme/tools");
    expect(html).toContain("3 repos");
    expect(html).toContain(`token expires ${soon}`);
    expect(html).toContain("text-warning");
    expect(html).toContain("Sync now");
  });

  it("offers no sync for a disconnected one", () => {
    const html = renderEnglish(
      <ConnectedGitlabCard provider={provider({ revokedAt: new Date(0), repoCount: null })} />,
    );
    expect(html).toContain("revoked");
    expect(html).not.toContain("Sync now");
  });
});
