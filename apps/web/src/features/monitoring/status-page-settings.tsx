/**
 * A status page's settings form and its delete. Settings save on submit with
 * the page's `version`; a conflict reads as the server's own message above the
 * form.
 */
import { useState } from "react";

import { statusPageFormSchema } from "@otterdeploy/shared/monitoring";
import { useNavigate } from "@tanstack/react-router";
import { Result } from "better-result";
import { toast } from "sonner";

import { TypedConfirmDialog } from "@/shared/components/typed-confirm-dialog";
import { Alert, AlertDescription } from "@/shared/components/ui/alert";
import { Button } from "@/shared/components/ui/button";
import { Field, FieldDescription, FieldError, FieldLabel } from "@/shared/components/ui/field";
import { Input } from "@/shared/components/ui/input";
import { orpc } from "@/shared/server/orpc";

import type { StatusPageDetail } from "./status-page-editor";

import { invalidateStatusPages } from "./data/monitoring";
import { useMonitoringForm } from "./form/kit";
import { errorMessage, report } from "./persist";

const VISIBILITY_OPTIONS = [
  { value: "public", label: "Public" },
  { value: "private", label: "Private" },
];

export function SettingsForm({ page }: { page: StatusPageDetail }) {
  const [serverError, setServerError] = useState<string | null>(null);
  const form = useMonitoringForm({
    defaultValues: {
      name: page.name,
      slug: page.slug,
      description: page.description,
      accent: page.accent,
      visibility: page.visibility,
    },
    validators: { onChange: statusPageFormSchema },
    onSubmit: async ({ value }) => {
      setServerError(null);
      const written = await Result.tryPromise({
        try: () =>
          orpc.monitoring.statusPages.update.call({ id: page.id, version: page.version, ...value }),
        catch: (error) => errorMessage(error, "Could not save the page."),
      });
      if (written.isErr()) {
        setServerError(written.error);
        return;
      }
      void invalidateStatusPages();
      toast.success("Page saved");
    },
  });

  return (
    <form
      noValidate
      className="flex max-w-xl flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        void form.handleSubmit();
      }}
    >
      {serverError ? (
        <Alert variant="destructive">
          <AlertDescription>{serverError}</AlertDescription>
        </Alert>
      ) : null}
      <form.AppField name="name">{(field) => <field.TextField label="Name" />}</form.AppField>
      <form.AppField name="slug">
        {(field) => (
          <field.TextField label="URL slug" mono spellCheck={false} autoCapitalize="off" />
        )}
      </form.AppField>
      <form.AppField name="description">
        {(field) => <field.TextareaField label="Description" rows={3} />}
      </form.AppField>
      <div className="grid grid-cols-2 gap-3">
        <form.Field name="accent">
          {(field) => (
            <Field data-invalid={field.state.meta.errors.length > 0 || undefined}>
              <FieldLabel htmlFor={field.name}>Accent</FieldLabel>
              <div className="flex items-center gap-2">
                <input
                  aria-label="Accent colour"
                  type="color"
                  className="size-8 shrink-0 cursor-pointer rounded-lg border border-input bg-transparent p-0.5"
                  value={
                    /^#[0-9a-fA-F]{6}$/.test(field.state.value) ? field.state.value : "#315dd3"
                  }
                  onChange={(e) => field.handleChange(e.target.value)}
                />
                <Input
                  id={field.name}
                  className="font-mono"
                  value={field.state.value}
                  onBlur={field.handleBlur}
                  onChange={(e) => field.handleChange(e.target.value)}
                  spellCheck={false}
                />
              </div>
              {field.state.meta.isTouched ? <FieldError errors={field.state.meta.errors} /> : null}
            </Field>
          )}
        </form.Field>
        <div className="flex flex-col gap-1.5">
          <form.AppField name="visibility">
            {(field) => <field.SelectField label="Visibility" options={VISIBILITY_OPTIONS} />}
          </form.AppField>
          <form.Subscribe selector={(s) => s.values.visibility}>
            {(visibility) =>
              page.publishedAt && visibility === "private" ? (
                <FieldDescription>Saving as private unpublishes the page.</FieldDescription>
              ) : null
            }
          </form.Subscribe>
        </div>
      </div>
      <div className="flex justify-end">
        <form.Subscribe selector={(s) => [s.canSubmit, s.isSubmitting, s.isDirty] as const}>
          {([canSubmit, isSubmitting, isDirty]) => (
            <Button type="submit" size="sm" disabled={!canSubmit || isSubmitting || !isDirty}>
              Save
            </Button>
          )}
        </form.Subscribe>
      </div>
    </form>
  );
}

export function DangerZone({ page, orgSlug }: { page: StatusPageDetail; orgSlug: string }) {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const remove = async () => {
    const ok = await report(
      orpc.monitoring.statusPages.delete
        .call({ id: page.id, version: page.version })
        .then(() => invalidateStatusPages()),
      { success: `Deleted ${page.name}`, failure: "Could not delete the page." },
    );
    setOpen(false);
    if (ok) {
      void navigate({
        to: "/$orgSlug/monitoring",
        params: { orgSlug },
        search: { tab: "status-pages" },
      });
    }
  };
  return (
    <div className="flex items-center justify-between gap-4 border-t border-border/60 pt-6">
      <span className="text-sm text-muted-foreground">Delete this page</span>
      <TypedConfirmDialog
        open={open}
        onOpenChange={setOpen}
        trigger={
          <Button variant="destructive" size="sm">
            Delete page
          </Button>
        }
        title={`Delete ${page.name}?`}
        description="The public address stops serving at once. Incidents and maintenance windows stay, without this page's components."
        confirmPhrase={page.slug}
        confirmLabel="Delete page"
        onConfirm={() => void remove()}
      />
    </div>
  );
}
