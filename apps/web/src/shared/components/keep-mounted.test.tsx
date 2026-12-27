// @vitest-environment jsdom
/** Hiding a panel must not end what it holds open (a shell's socket). */
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";

import { expect, it, vi } from "vite-plus/test";

import { KeepMounted } from "./keep-mounted";

it("opens on first show and stays open while hidden", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const open = vi.fn();
  const close = vi.fn();
  function Connection() {
    useEffect(() => {
      open();
      return close;
    }, []);
    return null;
  }
  const host = document.createElement("div");
  const root = createRoot(host);
  const render = (shown: boolean) =>
    act(async () =>
      root.render(
        <KeepMounted shown={shown} className="absolute inset-0">
          <Connection />
        </KeepMounted>,
      ),
    );

  await render(false);
  expect(open).not.toHaveBeenCalled();
  await render(true);
  await render(false);
  await render(true);
  expect(open).toHaveBeenCalledTimes(1);
  expect(close).not.toHaveBeenCalled();
  await render(false);
  expect(host.firstElementChild?.className).toContain("invisible");

  await act(async () => root.unmount());
  expect(close).toHaveBeenCalledTimes(1);
});
