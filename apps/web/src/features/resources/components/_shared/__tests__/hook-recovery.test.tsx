/** What a failed deploy hook looks like: on its deployment, and in the timeline. */
import type { DeploymentRelease } from "@otterdeploy/shared/deployment-release";

import { renderToStaticMarkup } from "react-dom/server";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("@/shared/server/orpc", () => ({
  queryClient: {},
  orpc: {
    deployment: {
      confirmRecovery: { mutationOptions: () => ({ mutationFn: async () => ({}) }) },
      listByProject: { key: () => ["list"] },
    },
  },
}));

import { buildTimeline } from "../deployment-timeline-model";
import { HookRecovery } from "../hook-recovery";

const failed: DeploymentRelease = {
  state: "requires-attention",
  failedPhase: "pre-deploy",
  errorMessage: "command exited 1: rails db:migrate",
  acknowledged: null,
  steps: [
    {
      phase: "pre-deploy",
      index: 0,
      commandDigest: "a".repeat(64),
      status: "succeeded",
      exitCode: 0,
    },
    {
      phase: "pre-deploy",
      index: 1,
      commandDigest: "b".repeat(64),
      status: "failed",
      exitCode: 1,
    },
  ],
};
const render = (release: DeploymentRelease | null) =>
  renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <HookRecovery release={release} projectId="prj_1" deploymentId="dep_1" />
    </QueryClientProvider>,
  );

describe("HookRecovery", () => {
  it("says deploys are on hold, what each command did, and asks for a note", () => {
    const html = render(failed);
    expect(html).toContain("Deploys are on hold");
    expect(html).toContain("Pre-deploy command 2");
    expect(html).toContain("failed, exit code 1");
    expect(html).toContain("Allow deploys again");
  });

  it("shows who confirmed it, and no form, afterwards", () => {
    const html = render({
      ...failed,
      acknowledged: { by: "ada@acme.com", at: "2026-12-27T08:00:00Z", note: "Dropped the column." },
    });
    expect(html).toContain("Dropped the column.");
    expect(html).toContain("ada@acme.com");
    expect(html).not.toContain("<form");
  });

  it("is not there when nothing needs attention", () => {
    expect(render(null)).toBe("");
    expect(render({ ...failed, state: "complete" })).toBe("");
  });
});

describe("the timeline", () => {
  const base = {
    errorMessage: "command exited 1: rails db:migrate",
    taskCount: 0,
    runningTaskCount: 0,
    completedAt: "2026-12-27T08:01:00Z",
    createdAt: "2026-12-27T08:00:00Z",
  };

  it("puts a failed migration on the pre-deploy step, not on the build", () => {
    const timeline = buildTimeline({ ...base, status: "failed", release: failed });
    expect(timeline.title).toBe("A pre-deploy hook failed");
    expect(timeline.phases.map((p) => `${p.key} ${p.state}`)).toEqual([
      "init done",
      "build done",
      "release failed",
      "deploy pending",
      "run pending",
    ]);
  });

  it("does not call a live app with a failed post-deploy hook a success", () => {
    const timeline = buildTimeline({
      ...base,
      status: "running",
      release: { ...failed, failedPhase: "post-deploy" },
    });
    expect(timeline).toMatchObject({
      title: "Live, but a post-deploy hook failed",
      tone: "degraded",
    });
  });
});
