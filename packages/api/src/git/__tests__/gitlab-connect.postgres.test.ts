/**
 * Connecting a GitLab, through the real procedure, against a migrated
 * database. GitLab itself is a stand-in behind the real outbound policy.
 */
import { call, ORPCError } from "@orpc/server";
import { db } from "@otterdeploy/db";
import { gitInstallation, gitProvider, gitRepo } from "@otterdeploy/db/schema/git";
import { Result } from "better-result";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { Context } from "../../context";

vi.mock("@otterdeploy/shared/egress-policy", async (importOriginal) => {
  const { onFakeNetwork } = await import("./fake-network");
  return onFakeNetwork(await importOriginal());
});

vi.mock("@otterdeploy/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@otterdeploy/auth")>()),
  auth: { api: { hasPermission: async () => ({ success: true }) } },
}));

const { createMemberContext } = await import("../../__tests__/postgres-actors");
const { seedGitRepo, seedOrganization } = await import("../../__tests__/postgres-seed");
const { appRouter } = await import("../../routers");
const { resolveManifestRepo } = await import("../../routers/project/manifest-repo");
const { resolveRepoCloneBinding } = await import("../repo-binding");
const { accountPathOf, gitlabHostOf } = await import("../gitlab-connect");
const { loadGitlabConnection } = await import("../gitlab-connection");
const { network } = await import("./fake-network");

const TOKEN = "glpat-first-token";
const project = (id: number, path: string) => ({
  id,
  path_with_namespace: path,
  default_branch: "main",
  visibility: "private",
});

/** Tokens GitLab knows, with their scopes and the projects they reach. */
const tokens = new Map<string, { scopes: string[]; projects: ReturnType<typeof project>[] }>();

beforeEach(() => {
  network.reset();
  network.dns.set("git.example.com", "93.184.216.34");
  network.gitlab = (path, token) => {
    const known = tokens.get(token ?? "");
    if (!known) return { status: 401, body: { message: "401 Unauthorized" } };
    if (path === "/personal_access_tokens/self") {
      return { body: { scopes: known.scopes, expires_at: "2028-01-31" } };
    }
    return path.startsWith("/projects?") ? { body: known.projects } : { status: 404, body: {} };
  };
  tokens.clear();
  tokens.set(TOKEN, {
    scopes: ["read_api", "read_repository"],
    projects: [project(7, "acme/app"), project(8, "acme/tools/cli")],
  });
});

async function world() {
  const organizationId = await seedOrganization("gitlab");
  return { organizationId, member: await createMemberContext(organizationId) };
}

/** The same session, as the installation administrator. */
function asInstallAdmin(context: Context): Context {
  if (context.actor?.kind !== "session") throw new Error("not a session");
  const user = { ...context.actor.user, isInstallAdmin: true };
  return { ...context, actor: { ...context.actor, user } };
}

const connect = (
  context: Context,
  over: Partial<{
    baseUrl: string;
    token: string;
    allowPrivateAddress: boolean;
    installationId: string;
  }> = {},
) =>
  call(
    appRouter.git.connectGitlab,
    { baseUrl: "https://git.example.com", token: TOKEN, ...over },
    { context, path: ["git", "connectGitlab"] },
  );

const refusal = async (attempt: Promise<unknown>) => {
  const tried = await Result.tryPromise({ try: () => attempt, catch: (cause) => cause });
  if (tried.isOk()) return "accepted";
  return tried.error instanceof ORPCError ? String(tried.error.code) : String(tried.error);
};

const connectionsOf = (organizationId: string) =>
  db
    .select({ installation: gitInstallation, provider: gitProvider })
    .from(gitInstallation)
    .innerJoin(gitProvider, eq(gitProvider.id, gitInstallation.providerId))
    .where(eq(gitProvider.organizationId, organizationId));

describe("connecting", () => {
  it("lists what the token reaches, and keeps the token encrypted", async () => {
    const { organizationId, member } = await world();
    const connected = await connect(member);
    expect(connected).toMatchObject({ accountLogin: "acme", repoCount: 2 });

    const [row] = await connectionsOf(organizationId);
    expect(row?.installation.accessTokenExpiresOn).toBe("2028-01-31");
    expect(row?.installation.accessTokenCiphertext).toMatch(/^v2:git-secrets:/);
    expect(JSON.stringify(row)).not.toContain(TOKEN);
    const loaded = await loadGitlabConnection(row?.installation.installationId ?? "");
    expect(loaded.unwrap()).toMatchObject({ host: "git.example.com", token: TOKEN });

    const input = { installationId: connected.installationId };
    const repos = await call(appRouter.git.listRepos, input, { context: member });
    expect(repos.map(({ ref, cloneUrl }) => ({ ref, cloneUrl }))).toEqual([
      { ref: "git.example.com/acme/app", cloneUrl: "https://git.example.com/acme/app.git" },
      {
        ref: "git.example.com/acme/tools/cli",
        cloneUrl: "https://git.example.com/acme/tools/cli.git",
      },
    ]);
    // Nothing that is read back has the token in it.
    const listed = await call(appRouter.git.list, {}, { context: member });
    expect(JSON.stringify(listed)).not.toContain("glpat");
  });

  it("stores nothing when the token is wrong, under-scoped or reaches nothing", async () => {
    const { organizationId, member } = await world();
    tokens.set("no-repo-scope", { scopes: ["read_api"], projects: [project(7, "acme/app")] });
    tokens.set("guest", { scopes: ["api"], projects: [] });
    for (const token of ["unknown", "no-repo-scope", "guest"]) {
      expect(await refusal(connect(member, { token }))).toBe("TOKEN_REJECTED");
    }
    expect(await connectionsOf(organizationId)).toEqual([]);
  });

  it("allows a private address only to an installation administrator, for that host", async () => {
    const { organizationId, member } = await world();
    network.dns.set("git.example.com", "192.168.4.2");
    expect(await refusal(connect(member))).toBe("HOST_NOT_ALLOWED");
    expect(await refusal(connect(member, { allowPrivateAddress: true }))).toBe("FORBIDDEN");
    expect(network.seen).toEqual([]);

    await connect(asInstallAdmin(member), { allowPrivateAddress: true });
    // The approval holds for the next token on the same host…
    const [first] = await connectionsOf(organizationId);
    await connect(member, { installationId: first?.installation.id });
    expect(await connectionsOf(organizationId)).toHaveLength(1);
    // …and ends with the host.
    await call(
      appRouter.git.disconnect,
      { installationId: first?.installation.id ?? "" },
      { context: member },
    );
    network.dns.set("other.example.com", "192.168.4.3");
    const other = { baseUrl: "https://other.example.com" };
    expect(await refusal(connect(member, other))).toBe("HOST_NOT_ALLOWED");
  });

  it("is one GitLab per organization while it is in use", async () => {
    const { member } = await world();
    await connect(member);
    network.dns.set("other.example.com", "93.184.216.35");
    expect(await refusal(connect(member, { baseUrl: "https://other.example.com" }))).toBe(
      "HOST_IN_USE",
    );
  });

  it("does not replace another organization's token", async () => {
    const { member } = await world();
    const stranger = await world();
    const { installationId } = await connect(member);
    await connect(stranger.member);
    expect(await refusal(connect(stranger.member, { installationId }))).toBe("NOT_FOUND");
  });
});

describe("the repository rows", () => {
  it("survive a disconnect and a new token, so services stay bound", async () => {
    const { organizationId, member } = await world();
    const { installationId } = await connect(member);
    const ref = "git.example.com/acme/app";
    const before = await resolveManifestRepo(ref, organizationId);
    if (!before) return expect.fail("not resolved");

    await call(appRouter.git.disconnect, { installationId }, { context: member });
    const [gone] = await connectionsOf(organizationId);
    expect(gone?.installation.accessTokenCiphertext).toBeNull();
    const key = gone?.installation.installationId ?? "";
    expect((await loadGitlabConnection(key)).isErr()).toBe(true);

    tokens.set("glpat-second-token", { ...(tokens.get(TOKEN) ?? { scopes: [], projects: [] }) });
    await connect(member, { token: "glpat-second-token" });
    expect(await resolveManifestRepo(ref, organizationId)).toBe(before);
  });

  it("belong to the organization that connected them", async () => {
    const one = await world();
    const two = await world();
    await connect(one.member);
    await connect(two.member);
    const ref = "git.example.com/acme/app";
    const mine = await resolveManifestRepo(ref, one.organizationId);
    const theirs = await resolveManifestRepo(ref, two.organizationId);
    expect(mine).not.toBeNull();
    expect(mine).not.toBe(theirs);
    if (!mine) return;
    await expect(resolveRepoCloneBinding(mine, two.organizationId)).rejects.toThrow("not found");
    // Also once nothing connects them any more.
    await db.update(gitRepo).set({ installationId: null }).where(eq(gitRepo.id, mine));
    await expect(resolveRepoCloneBinding(mine, two.organizationId)).rejects.toThrow("not found");
    await expect(resolveRepoCloneBinding(mine, one.organizationId)).rejects.toThrow("GitLab");
  });

  it("are never taken for GitHub's of the same name, or the other way round", async () => {
    const { organizationId, member } = await world();
    await connect(member);
    expect(await resolveManifestRepo("acme/app", organizationId)).toBeNull();
    const onGithub = await seedGitRepo(organizationId, "acme/app");
    expect(await resolveManifestRepo("acme/app", organizationId)).toBe(onGithub);
    const onGitlab = await resolveManifestRepo("git.example.com/acme/app", organizationId);
    expect(onGitlab).not.toBeNull();
    expect(onGitlab).not.toBe(onGithub);
  });
});

describe("the address and the name of a connection", () => {
  it("takes an https address without anything behind it", () => {
    expect(gitlabHostOf("https://Git.Example.com/").unwrap()).toBe("git.example.com");
    expect(gitlabHostOf("git.example.com:8443").unwrap()).toBe("git.example.com:8443");
    for (const wrong of [
      "http://git.example.com",
      "https://git.example.com/acme",
      "https://u:p@git.example.com",
      "https://git",
      "not an address",
    ]) {
      expect(gitlabHostOf(wrong).isErr()).toBe(true);
    }
  });

  it("is named after the project, or the group its projects share", () => {
    const host = "git.example.com";
    expect(accountPathOf(["acme/app"], host)).toBe("acme/app");
    expect(accountPathOf(["acme/tools/a", "acme/tools/b"], host)).toBe("acme/tools");
    expect(accountPathOf(["acme/app", "acme/tools/b"], host)).toBe("acme");
    expect(accountPathOf(["acme/app", "other/app"], host)).toBe(host);
  });
});
