/** Add / edit one component of a status page, and the check it is bound to. */
import { idSchema } from "@otterdeploy/shared/id";
import { componentNameSchema } from "@otterdeploy/shared/monitoring";
import * as z from "zod";

import { orpc } from "@/shared/server/orpc";

import type { StatusPageDetail } from "./status-page-editor";

import { invalidateStatusPages } from "./data/monitoring";
import { FormDialog } from "./form/form-dialog";
import { useDialogForm } from "./form/use-dialog-form";
import { attempt } from "./persist";

export type Component = StatusPageDetail["components"][number];

const NONE = "__none__";
const schema = z.object({ name: componentNameSchema, checkId: z.string() });

export function ComponentDialog({
  open,
  onOpenChange,
  pageId,
  existing,
  checks,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  pageId: StatusPageDetail["id"];
  existing: Component | null;
  checks: { id: string; name: string }[];
}) {
  const { form, dialog } = useDialogForm({
    defaultValues: {
      name: existing?.name ?? "",
      checkId: existing?.checkId ?? NONE,
    } satisfies z.infer<typeof schema>,
    validator: schema,
    onOpenChange,
    submitLabel: existing ? "Save" : "Add",
    save: async (value) => {
      const checkId = value.checkId === NONE ? null : idSchema.healthCheck.parse(value.checkId);
      const saved = await attempt(
        () =>
          existing
            ? orpc.monitoring.statusPages.components.update.call({
                id: existing.id,
                version: existing.version,
                name: value.name,
                checkId,
              })
            : orpc.monitoring.statusPages.components.create.call({
                statusPageId: pageId,
                name: value.name,
                checkId,
              }),
        "Could not save the component.",
      );
      if (saved.isOk()) void invalidateStatusPages();
      return saved;
    },
  });
  const options = [
    { value: NONE, label: "No check" },
    ...checks.map((c) => ({ value: c.id, label: c.name })),
  ];

  return (
    <FormDialog {...dialog} open={open} title={existing ? "Edit component" : "Add component"}>
      <form.AppField name="name">
        {(field) => <field.TextField label="Name" placeholder="API" />}
      </form.AppField>
      <form.AppField name="checkId">
        {(field) => <field.SelectField label="Check" options={options} />}
      </form.AppField>
    </FormDialog>
  );
}
