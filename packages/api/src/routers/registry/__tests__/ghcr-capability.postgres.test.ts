/**
 * What the Registries page is told about ghcr.io and the GitHub App, through
 * the real procedures. An App with `packages: write` used to be reported "ok"
 * while ghcr.io refused it every private image, and the tag browser did not use
 * its login at all.
 */
import type { OrganizationId } from "@otterdeploy/shared/id";

import { call } from "@orpc/server";
import { db } from "@otterdeploy/db";
import { gitInstallation, gitProvider } from "@otterdeploy/db/schema/git";
import { serviceResource } from "@otterdeploy/db/schema/project";
import { Result } from "better-result";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const ghcr = vi.hoisted(() => ({
  /** Images anyone can read. */
  open: new Set<string>(),
  /** Private images the App's login can read. */
  app: new Set<string>(),
  listedAs: new Array<string>(),
}));
vi.mock("../image-probe", () => ({
  probeImage: async (image: string, auth: unknown) =>
    ghcr.open.has(image) || (auth && ghcr.app.has(image)) ? "readable" : "refused",
}));
vi.mock("../list-tags", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../list-tags")>()),
  fetchRegistryTags: async (input: { login: { kind: string } }) => {
    ghcr.listedAs.push(input.login.kind);
    return Result.ok({ tags: [], truncated: false });
  },
}));
vi.mock("../../../git/ghcr-auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../git/ghcr-auth")>()),
  deriveGhcrCredential: async () => ({ username: "x-access-token", password: "t" }),
}));

const { createKeyContext } = await import("../../../__tests__/postgres-actors");
const { seedOrganization, seedProject, seedService, uniq } =
  await import("../../../__tests__/postgres-seed");
const { registryRouter } = await import("..");

/** An organization whose GitHub App was granted packages, running `images`. */
async function seed(images: string[]): Promise<OrganizationId> {
  const organizationId = await seedOrganization("ghcr");
  const [provider] = await db
    .insert(gitProvider)
    .values({ organizationId, kind: "github", displayName: "GitHub" })
    .returning({ id: gitProvider.id });
  await db.insert(gitInstallation).values({
    providerId: provider?.id ?? expect.fail("no provider"),
    installationId: `${Math.floor(Math.random() * 1e9)}`,
    accountLogin: "acme",
    accountType: "organization",
    repoSelection: "all",
    permissions: { packages: "write" },
  });
  const project = await seedProject(organizationId);
  for (const image of images) {
    const { resourceId } = await seedService({
      projectId: project.projectId,
      environmentId: project.mainEnvironmentId,
      name: `s-${uniq()}`,
    });
    await db
      .update(serviceResource)
      .set({ image })
      .where(eq(serviceResource.resourceId, resourceId));
  }
  return organizationId;
}

const capability = (organizationId: OrganizationId) =>
  call(registryRouter.ghcrCapability, {}, { context: createKeyContext(organizationId, null) });

const PRIVATE = "ghcr.io/acme/private:1";
const PUBLIC = "ghcr.io/acme/public:1";

beforeEach(() => {
  ghcr.open = new Set([PUBLIC]);
  ghcr.app = new Set();
  ghcr.listedAs = [];
});

describe("registry.ghcrCapability", () => {
  it("is not ok when ghcr.io refuses the App a private image", async () => {
    expect(await capability(await seed([PRIVATE, PUBLIC]))).toMatchObject({
      available: false,
      reason: "not-readable",
      testedImage: PRIVATE,
    });
  });

  it("is ok once the App was seen to read one", async () => {
    ghcr.app.add(PRIVATE);
    expect(await capability(await seed([PRIVATE]))).toMatchObject({
      available: true,
      reason: "ok",
      testedImage: PRIVATE,
    });
  });

  it("does not take a public image, or none, as proof", async () => {
    for (const images of [[PUBLIC], []]) {
      expect(await capability(await seed(images))).toMatchObject({
        available: false,
        reason: "unproven",
        testedImage: null,
      });
    }
  });
});

it("registry.listTags uses the login a pull would", async () => {
  const context = createKeyContext(await seed([]), null);
  for (const image of ["ghcr.io/acme/private", "nginx"]) {
    await call(registryRouter.listTags, { image }, { context });
  }
  expect(ghcr.listedAs).toEqual(["github-app", "anonymous"]);
});
