import { toast } from "sonner";
import { beforeEach, expect, it, vi } from "vite-plus/test";

import { announceStackRedeploy } from "./stack-redeploy-toast";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), warning: vi.fn() } }));
beforeEach(() => vi.clearAllMocks());

const shown = () => vi.mocked(toast.warning).mock.calls[0]?.[1]?.description;

it("is a plain success when the file gets all it asks for", () => {
  announceStackRedeploy("Redeploying", []);
  expect(toast.success).toHaveBeenCalledOnce();
  expect(toast.warning).not.toHaveBeenCalled();
});

it("shows one warning per line, three at most, and where the rest is", () => {
  announceStackRedeploy("Redeploying", ["a", "b", "c"]);
  expect(shown()).toBe("a\nb\nc");
  vi.clearAllMocks();
  announceStackRedeploy("Redeploying", ["a", "b", "c", "d", "e"]);
  expect(shown()).toBe("a\nb\nc\n2 more in the deploy log.");
});
