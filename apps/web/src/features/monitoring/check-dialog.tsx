/**
 * Add / edit a health check. One component for both flows: `existing` set
 * means edit. Validation is the shared `checkFormSchema`, run on change so a
 * refusal appears under the field it belongs to, in the same words the server
 * would use.
 */
import { createId, ID_PREFIX } from "@otterdeploy/shared/id";
import {
  CHECK_PROTOCOL_LABEL,
  CHECK_PROTOCOLS,
  type CheckFormValues,
  checkFormSchema,
} from "@otterdeploy/shared/monitoring";
import { Temporal } from "@otterdeploy/shared/temporal";
import { toast } from "sonner";

import { type CheckRow, checksCollection } from "./data/monitoring";
import { FormDialog } from "./form/form-dialog";
import { useDialogForm } from "./form/use-dialog-form";
import { attempt } from "./persist";

const PROTOCOL_OPTIONS = CHECK_PROTOCOLS.map((value) => ({
  value,
  label: CHECK_PROTOCOL_LABEL[value],
}));

const PLACEHOLDER: Record<CheckFormValues["protocol"], string> = {
  http: "https://api.example.com/health",
  tcp: "db.example.com:5432",
  dns: "example.com",
  tls: "example.com:443",
};

function defaults(existing: CheckRow | null): CheckFormValues {
  return {
    name: existing?.name ?? "",
    protocol: existing?.protocol ?? "http",
    target: existing?.target ?? "",
    intervalSeconds: existing?.intervalSeconds ?? 60,
    timeoutMs: existing?.timeoutMs ?? 10_000,
    enabled: existing?.enabled ?? true,
  };
}

export function CheckDialog({
  open,
  onOpenChange,
  existing,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  existing: CheckRow | null;
}) {
  const isEdit = existing !== null;
  const { form, dialog } = useDialogForm({
    defaultValues: defaults(existing),
    validator: checkFormSchema,
    onOpenChange,
    submitLabel: isEdit ? "Save" : "Add check",
    save: async (value) => {
      // Optimistic placeholders; the refetch after persist replaces the row.
      const now = Temporal.Now.instant().toString();
      const tx = existing
        ? checksCollection.update(existing.id, (draft) => {
            Object.assign(draft, value);
          })
        : checksCollection.insert({
            id: createId(ID_PREFIX.healthCheck),
            ...value,
            status: null,
            uptime: { percent: null, days: [] },
            version: 1,
            createdAt: now,
            updatedAt: now,
          });
      const saved = await attempt(() => tx.isPersisted.promise, "Could not save the check.");
      if (saved.isOk()) toast.success(isEdit ? "Check updated" : "Check added");
      return saved;
    },
  });

  return (
    <FormDialog {...dialog} open={open} title={isEdit ? "Edit check" : "Add check"}>
      <form.AppField name="name">
        {(field) => <field.TextField label="Name" placeholder="Storefront" />}
      </form.AppField>
      <div className="grid grid-cols-[8rem_minmax(0,1fr)] gap-3">
        <form.AppField name="protocol">
          {(field) => <field.SelectField label="Protocol" options={PROTOCOL_OPTIONS} />}
        </form.AppField>
        <form.Subscribe selector={(s) => s.values.protocol}>
          {(protocol) => (
            <form.AppField name="target">
              {(field) => (
                <field.TextField
                  label="Target"
                  mono
                  placeholder={PLACEHOLDER[protocol]}
                  spellCheck={false}
                  autoCapitalize="off"
                />
              )}
            </form.AppField>
          )}
        </form.Subscribe>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <form.AppField name="intervalSeconds">
          {(field) => <field.NumberField label="Interval (seconds)" min={30} step={30} />}
        </form.AppField>
        <form.AppField name="timeoutMs">
          {(field) => <field.NumberField label="Timeout (ms)" min={1000} step={500} />}
        </form.AppField>
      </div>
    </FormDialog>
  );
}
