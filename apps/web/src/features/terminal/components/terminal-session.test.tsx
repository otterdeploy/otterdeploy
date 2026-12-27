// @vitest-environment jsdom
/**
 * A Ghostty core holds exactly one terminal: starting a second terminal on it
 * destroys the first. Two open sessions must therefore never be handed the
 * same core, or each draws over the other.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";

import { afterEach, expect, it, vi } from "vite-plus/test";

const seen = vi.hoisted(() => ({ cores: new Set<unknown>(), loads: 0 }));

vi.mock("@wterm/react/css", () => ({}));
vi.mock("@wterm/ghostty", () => ({
  GhosttyCore: { load: () => Promise.resolve({ core: ++seen.loads }) },
}));
vi.mock("@wterm/react", () => ({
  useTerminal: () => ({ ref: { current: null }, write: () => {} }),
  Terminal: ({ core }: { core: unknown }) => {
    seen.cores.add(core);
    return null;
  },
}));
vi.mock("../data/use-shell-connection", () => ({
  useShellConnection: () => ({
    wsRef: { current: null },
    hasOutput: true,
    stepUpPromptOpen: false,
    resolveStepUp: () => {},
    cancelStepUp: () => {},
  }),
}));
vi.mock("./step-up-dialog", () => ({ StepUpDialog: () => null }));

import type { SessionSource } from "../types";

import { TerminalSession } from "./terminal-session";

const root = createRoot(document.createElement("div"));
afterEach(() => act(() => root.unmount()));

it("gives every open session its own core, and keeps it across renders", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const source: SessionSource = {
    kind: "container",
    project: "shop",
    service: "web",
    replica: "1",
    containerId: "abc",
  };
  const render = (active: boolean) =>
    act(async () =>
      root.render(
        <>
          <TerminalSession source={source} active={active} />
          <TerminalSession source={source} active={!active} />
        </>,
      ),
    );
  await render(true);
  expect(seen.cores.size).toBe(2);
  await render(false);
  expect(seen.cores.size).toBe(2);
});
