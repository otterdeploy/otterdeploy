import { useState } from "react";

import { useMutation } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";

import { authClient } from "@/lib/auth-client";
import { invalidateAuth } from "@/lib/auth-queries";
import { Alert, AlertDescription } from "@/shared/components/ui/alert";
import { Field, FieldLabel } from "@/shared/components/ui/field";
import { Input } from "@/shared/components/ui/input";
import { actInOrganization } from "@/shared/server/acting-organization";
import { orpc } from "@/shared/server/orpc";

import { AskFooter, GuideShell } from "../guide-shell";
import { projectSlugOf } from "../model";
import { Hint, PaneTable, Said, Skel, answerCell, questionCell, sourceCell } from "../parts";
import { useGuide, type GuideOrg } from "../use-guide";

const suffix = () => Math.random().toString(36).slice(2, 6);

/** better-auth refuses a taken slug; retry with a short suffix a few times. */
async function createOrganization(name: string): Promise<GuideOrg> {
  const base = projectSlugOf(name);
  let lastError = "Could not create the workspace";
  for (const slug of [base, `${base}-${suffix()}`, `${base}-${suffix()}`]) {
    const created = await authClient.organization.create({ name: name.trim(), slug });
    if (created.data) {
      const activated = await authClient.organization.setActive({
        organizationId: created.data.id,
      });
      if (activated.error)
        throw new Error(activated.error.message ?? "Could not open the workspace");
      return { id: created.data.id, slug: created.data.slug, name: created.data.name };
    }
    lastError = created.error?.message ?? lastError;
    if (!/slug/i.test(lastError)) break;
  }
  throw new Error(lastError);
}

export function WorkspacePage() {
  const { state, setOrg, user } = useGuide();
  const navigate = useNavigate();
  const [name, setName] = useState("");
  const slug = projectSlugOf(name || "");

  const create = useMutation({
    mutationKey: ["onboarding", "createWorkspace"],
    mutationFn: () => createOrganization(name),
    onSuccess: async (org) => {
      // The guide's next pages act in the new workspace.
      actInOrganization(org.id);
      // The org list and the session's active org just changed; drop both or
      // the app gate sends the person straight back here.
      await invalidateAuth();
      setOrg(org);
      await orpc.onboarding.save.call({ page: "repos", state });
      void navigate({ to: "/onboarding", search: { page: "repos" } });
    },
  });

  const submit = () => {
    if (name.trim() && !create.isPending) create.mutate();
  };

  return (
    <GuideShell
      ask={
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          {create.error ? (
            <Alert variant="destructive">
              <AlertDescription>{create.error.message}</AlertDescription>
            </Alert>
          ) : null}
          <Field>
            {/* The hint sits beside the label, not in it: a button inside a
                label would become part of the input's accessible name. */}
            <span className="flex items-center gap-1">
              <FieldLabel htmlFor="workspace-name">Name</FieldLabel>
              <Hint text="Shown in the sidebar and in invite emails. You can rename it later." />
            </span>
            <Input
              id="workspace-name"
              autoFocus
              autoComplete="organization"
              placeholder="Acme"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </Field>
          <Said tone="info">Next, we read this server and the code you want to run.</Said>
        </form>
      }
      footer={
        <AskFooter
          showBack={false}
          primary={{
            label: "Create workspace",
            onClick: submit,
            disabled: !name.trim(),
            pending: create.isPending,
          }}
        />
      }
      pane={
        <PaneTable
          title="Workspace"
          sub={name.trim() ? "1 of 3 answered" : "not created yet"}
          columns={[
            { label: "Field", className: "w-[30%]" },
            { label: "Value" },
            { label: "Source", className: "w-[26%]", mobile: false },
          ]}
        >
          <tr>
            <td className={questionCell}>Name</td>
            <td className={answerCell}>{name.trim() || <Skel width="50%" />}</td>
            <td className={sourceCell}>{name.trim() ? "your answer" : ""}</td>
          </tr>
          <tr>
            <td className={questionCell}>URL</td>
            <td className={answerCell}>
              {name.trim() ? (
                <span className="font-mono text-[12.5px]">/{slug}</span>
              ) : (
                <Skel width="40%" />
              )}
            </td>
            <td className={sourceCell}>{name.trim() ? "from the name" : ""}</td>
          </tr>
          <tr>
            <td className={questionCell}>Owner</td>
            <td className={answerCell}>{user.email}</td>
            <td className={sourceCell}>your account</td>
          </tr>
        </PaneTable>
      }
    />
  );
}
