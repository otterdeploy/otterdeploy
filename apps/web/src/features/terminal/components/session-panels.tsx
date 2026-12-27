import { KeepMounted } from "@/shared/components/keep-mounted";

import type { Session } from "../types";
import type { ConnState } from "./terminal-session";

import { TerminalSession } from "./terminal-session";

/**
 * The mounted terminals. Shared by the in-app terminal page and the popout
 * window so the two can't drift apart.
 */
export function SessionPanels({
  sessions,
  activeId,
  onConnChange,
}: {
  sessions: Session[];
  activeId: string | null;
  onConnChange: (id: string, conn: ConnState) => void;
}) {
  return (
    <div className="relative min-h-0 flex-1 overflow-hidden bg-[oklch(0.12_0_0)] p-2">
      {sessions.map((s) => {
        const isActive = s.id === activeId;
        return (
          <KeepMounted key={s.id} shown={isActive} className="absolute inset-2">
            <TerminalSession
              source={s.source}
              active={isActive}
              onConnChange={(conn) => onConnChange(s.id, conn)}
            />
          </KeepMounted>
        );
      })}
    </div>
  );
}
