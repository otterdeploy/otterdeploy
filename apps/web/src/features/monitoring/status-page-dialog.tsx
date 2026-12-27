/**
 * Create a status page: name and URL slug. Everything else (description,
 * colour, components, domains, visibility) is edited on the page itself,
 * which the dialog navigates to on success.
 */
import { useState } from "react";

import { statusPageFormSchema } from "@otterdeploy/shared/monitoring";
import { useNavigate, useParams } from "@tanstack/react-router";
import { Result } from "better-result";
import * as z from "zod";

import { orpc } from "@/shared/server/orpc";

import { invalidateStatusPages } from "./data/monitoring";
import { FormDialog } from "./form/form-dialog";
import { useDialogForm } from "./form/use-dialog-form";
import { errorMessage } from "./persist";

const createSchema = statusPageFormSchema.pick({ name: true, slug: true });

/** "Acme Status" → "acme-status". */
export function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63);
}

export function StatusPageDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { orgSlug } = useParams({ from: "/_app/$orgSlug" });
  const navigate = useNavigate();
  const [slugTouched, setSlugTouched] = useState(false);

  const { form, dialog } = useDialogForm({
    defaultValues: { name: "", slug: "" } satisfies z.infer<typeof createSchema>,
    validator: createSchema,
    onOpenChange,
    submitLabel: "Create page",
    onClosed: () => setSlugTouched(false),
    save: async (value) => {
      const created = await Result.tryPromise({
        try: () => orpc.monitoring.statusPages.create.call(value),
        catch: (error) => errorMessage(error, "Could not create the status page."),
      });
      if (created.isOk()) {
        void invalidateStatusPages();
        void navigate({
          to: "/$orgSlug/monitoring/status-pages/$pageId",
          params: { orgSlug, pageId: created.value.id },
        });
      }
      return created;
    },
  });

  return (
    <FormDialog {...dialog} open={open} title="New status page">
      <form.AppField
        name="name"
        listeners={{
          onChange: ({ value }) => {
            if (!slugTouched) {
              form.setFieldValue("slug", slugify(value), { dontRunListeners: true });
            }
          },
        }}
      >
        {(field) => <field.TextField label="Name" placeholder="Acme status" />}
      </form.AppField>
      <form.AppField name="slug" listeners={{ onChange: () => setSlugTouched(true) }}>
        {(field) => (
          <field.TextField
            label="URL slug"
            hint={`/status/${orgSlug}/${field.state.value || "…"}`}
            mono
            spellCheck={false}
            autoCapitalize="off"
          />
        )}
      </form.AppField>
    </FormDialog>
  );
}
