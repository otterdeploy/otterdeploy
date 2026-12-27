import { Suspense, use, useEffect, useRef, useState } from "react";

import { GhosttyCore } from "@wterm/ghostty";
// @ts-expect-error, CSS-only side-effect import; @wterm/react ships a
// `/css` entry that Vite injects. No type declarations.
import "@wterm/react/css";
import { Terminal, useTerminal, type WTerm } from "@wterm/react";
import { useTranslation } from "react-i18next";

import type { ClientMessage } from "@/messages";

import { Spinner } from "@/shared/components/ui/spinner";

import type { ConnState } from "../data/use-shell-connection";
import type { SessionSource } from "../types";

import { useShellConnection } from "../data/use-shell-connection";
import { StepUpDialog } from "./step-up-dialog";

export type { ConnState } from "../data/use-shell-connection";

interface Props {
  source: SessionSource;
  /** Whether this session is the visible tab. Inactive sessions stay mounted
   *  with `display: none` so their WebSocket + terminal state survives tab
   *  switches. */
  active: boolean;
  onConnChange?: (conn: ConnState) => void;
}

function targetLabel(source: SessionSource): string {
  switch (source.kind) {
    case "container":
      return `${source.service} · ${source.replica}`;
    case "ssh":
      return source.mode === "local" ? "the host shell" : `ssh · ${source.node}`;
    case "database":
      return `db · ${source.service}`;
  }
}

/**
 * One shell in one terminal. Every session loads its OWN Ghostty core: a core
 * holds a single terminal, and starting a second one on it tears down the
 * first, so sessions sharing a core draw over each other. The WASM file is
 * fetched and compiled once by the package; each load is a cheap new instance.
 */
export function TerminalSession(props: Props) {
  const [core] = useState(() => GhosttyCore.load());
  return (
    <Suspense fallback={<Connecting />}>
      <ShellTerminal {...props} corePromise={core} />
    </Suspense>
  );
}

function Connecting() {
  const { t } = useTranslation();
  return (
    <div className="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 bg-[oklch(0.12_0_0)]">
      <Spinner className="size-4 text-muted-foreground" />
      <span className="font-mono text-[11px] text-muted-foreground">
        {t("terminal.connecting")}
      </span>
    </div>
  );
}

function ShellTerminal({
  source,
  active,
  onConnChange,
  corePromise,
}: Props & { corePromise: Promise<GhosttyCore> }) {
  const core = use(corePromise);
  const { ref, write } = useTerminal();
  const { wsRef, hasOutput, stepUpPromptOpen, resolveStepUp, cancelStepUp } = useShellConnection(
    source,
    {
      write,
      onConnChange,
    },
  );

  // Scrollback. wterm keeps a 10k-line history and prepends it into its root
  // element, flipping that element to `overflow-y:auto` once there's history
  // (`.wterm.has-scrollback`). In our embedding the wheel event was bubbling
  // past that scroll container and scrolling the page instead of the buffer,
  // so history was effectively unreachable. Capture the wheel on the terminal
  // element and drive `scrollTop` ourselves, and only swallow the event when
  // there's actually scrollback to move through, so a terminal that fits its
  // viewport still lets the page scroll normally.
  const detachWheelRef = useRef<(() => void) | null>(null);
  const handleReady = (wt: WTerm) => {
    const el = wt.element;
    const onWheel = (e: WheelEvent) => {
      // scrollHeight > clientHeight means there's history above the viewport.
      if (el.scrollHeight - el.clientHeight <= 1) return;
      // Normalise the delta: trackpads report pixels (deltaMode 0), but mouse
      // wheels often report lines (1) or pages (2), which would otherwise
      // scroll a few pixels per notch.
      const step = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? el.clientHeight : 1;
      el.scrollTop += e.deltaY * step;
      e.preventDefault();
    };
    el.addEventListener("wheel", onWheel, { passive: false });

    // Follow-output pinning. wterm's own "stick to the bottom on output" is
    // broken by an off-by-a-row: its scroll-to-bottom rounds scrollTop DOWN to
    // a row-height multiple, and its at-bottom check treats a gap >= 5px as
    // "the user scrolled up". Whenever the pane height isn't a clean multiple
    // of the row height the rounded pin leaves such a gap, so the very next
    // write disengages following for good and the viewport strands somewhere
    // in the scrollback while output keeps growing below it. Keep our own
    // follow flag (a generous near-bottom threshold, one row plus slack, so
    // wterm's rounded pin still counts as "at bottom") and re-pin to the
    // exact bottom after every content mutation.
    let follow = true;
    const nearBottom = () => el.scrollHeight - el.scrollTop - el.clientHeight < 32;
    const onScroll = () => {
      follow = nearBottom();
      // Snap the last stretch: wterm's rounded pin stops up to a row short,
      // which would leave the prompt row clipped. Converges in one step (the
      // re-entrant scroll event finds scrollTop already exact).
      if (follow) {
        const exact = el.scrollHeight - el.clientHeight;
        if (el.scrollTop < exact) el.scrollTop = exact;
      }
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    const observer = new MutationObserver(() => {
      if (follow) el.scrollTop = el.scrollHeight - el.clientHeight;
    });
    observer.observe(el, { childList: true, characterData: true, subtree: true });

    detachWheelRef.current = () => {
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("scroll", onScroll);
      observer.disconnect();
    };
  };
  useEffect(() => () => detachWheelRef.current?.(), []);

  // Visibility is handled by the parent (absolute-positioned overlay so the
  // terminal stays measured at the parent's real size when inactive. The
  // old `display: none` toggle made Ghostty's autoResize see 0×0 and then
  // jump-resize on switch, which wrecked the scrollback).
  void active;
  // Before the shell's first prompt lands, the xterm surface is just an empty
  // black rect: indistinguishable from "broken". Cover it until the first
  // byte of real content (success or error) actually lands.
  const showConnecting = !hasOutput;
  return (
    <div className="relative h-full w-full overflow-hidden">
      <Terminal
        ref={ref}
        core={core}
        autoResize
        // `wterm-fill`, not `absolute inset-0`: the vendor stylesheet is
        // unlayered and outranks Tailwind utilities, so the override has to
        // live in index.css at `.wterm.wterm-fill`. See the note there.
        className="wterm-fill"
        onReady={handleReady}
        onData={(data) => {
          const ws = wsRef.current;
          if (ws?.readyState === WebSocket.OPEN) {
            ws.send(new TextEncoder().encode(data));
          }
        }}
        onResize={(cols, rows) => {
          const ws = wsRef.current;
          if (ws?.readyState !== WebSocket.OPEN) return;
          const msg: ClientMessage = { type: "session:resize", cols, rows };
          ws.send(JSON.stringify(msg));
        }}
      />
      {showConnecting ? <Connecting /> : null}
      <StepUpDialog
        open={stepUpPromptOpen}
        targetLabel={targetLabel(source)}
        onVerified={resolveStepUp}
        onCancel={() => cancelStepUp(new Error("Sign-in cancelled."))}
      />
    </div>
  );
}
