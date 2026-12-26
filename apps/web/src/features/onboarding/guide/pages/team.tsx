import { useState } from "react";

import { Cancel01Icon, PlusSignIcon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";

import { Button } from "@/shared/components/ui/button";
import { Input } from "@/shared/components/ui/input";

import { AskFooter, GuideShell } from "../guide-shell";
import { PaneTable, Pill, Said, answerCell, questionCell } from "../parts";
import { useGuide } from "../use-guide";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function TeamPage() {
  const { state, update, next, user } = useGuide();
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<"admin" | "member">("member");
  const trimmed = email.trim().toLowerCase();
  const duplicate =
    state.invites.some((i) => i.email === trimmed) || trimmed === user.email.toLowerCase();

  const add = () => {
    if (!EMAIL.test(trimmed) || duplicate) return;
    update((s) => ({ ...s, invites: [...s.invites, { email: trimmed, role }] }));
    setEmail("");
  };

  return (
    <GuideShell
      ask={
        <>
          <form
            className="flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              add();
            }}
          >
            <Input
              autoFocus
              type="email"
              aria-label="Email address"
              placeholder="name@company.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
            <select
              aria-label="Role"
              value={role}
              onChange={(e) => setRole(e.target.value === "admin" ? "admin" : "member")}
              className="h-9 rounded-[10px] border border-input bg-background px-2 text-sm"
            >
              <option value="member">Member</option>
              <option value="admin">Admin</option>
            </select>
            <Button type="submit" variant="outline" disabled={!EMAIL.test(trimmed) || duplicate}>
              <HugeiconsIcon icon={PlusSignIcon} strokeWidth={2} />
              Add
            </Button>
          </form>
          {duplicate && trimmed ? <Said tone="info">Already on the list.</Said> : null}
          <Said tone="info">
            Invites go out at launch. Each one also gets a link you can copy, in case email isn't
            set up on this server.
          </Said>
        </>
      }
      footer={
        <AskFooter
          primary={{ label: "Continue", onClick: next }}
          link={
            state.invites.length === 0 ? { label: "Just me for now", onClick: next } : undefined
          }
        />
      }
      pane={
        <PaneTable
          title="Team"
          sub={`${state.invites.length + 1} ${state.invites.length === 0 ? "person" : "people"}`}
          columns={[
            { label: "Person" },
            { label: "Role", className: "w-[20%]" },
            { label: "Status", className: "w-[30%]" },
          ]}
        >
          <tr>
            <td className={answerCell}>
              {user.name || user.email}{" "}
              {user.name ? (
                <span className="font-mono text-xs font-normal text-muted-foreground">
                  {user.email}
                </span>
              ) : null}
            </td>
            <td className={questionCell}>Owner</td>
            <td className={questionCell}>you</td>
          </tr>
          {state.invites.map((invite) => (
            <tr key={invite.email}>
              <td className={answerCell}>
                <span className="font-mono text-[12.5px]">{invite.email}</span>
              </td>
              <td className={questionCell}>{invite.role === "admin" ? "Admin" : "Member"}</td>
              <td className={questionCell}>
                <span className="flex items-center justify-between gap-2">
                  <Pill>invited at launch</Pill>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={`Remove ${invite.email}`}
                    title="Remove"
                    onClick={() =>
                      update((s) => ({
                        ...s,
                        invites: s.invites.filter((i) => i.email !== invite.email),
                      }))
                    }
                  >
                    <HugeiconsIcon icon={Cancel01Icon} strokeWidth={1.8} />
                  </Button>
                </span>
              </td>
            </tr>
          ))}
        </PaneTable>
      }
    />
  );
}
