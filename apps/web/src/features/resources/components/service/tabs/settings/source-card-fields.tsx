/**
 * Presentational field pieces + form-state hook for the service Source card.
 * Split out of source-card.tsx to keep that file under the max-lines cap (same
 * reason the deploy wizard splits source-pickers.tsx out of source.tsx). The
 * pickers reuse the deploy wizard's components, app Select (not native) for the
 * installation, a searchable Combobox for the repository.
 */

import { GithubIcon, GitlabIcon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useTranslation } from "react-i18next";

import { isGitlabRef, repoWebUrl } from "@/features/resources/lib/repo-url";
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
} from "@/shared/components/ui/combobox";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/shared/components/ui/select";
import { Spinner } from "@/shared/components/ui/spinner";
import { Switch } from "@/shared/components/ui/switch";

/** Installation picker: the app Select (Base UI), mirroring the deploy wizard. */
export function InstallationField({
  installations,
  value,
  onChange,
}: {
  installations: { id: string; label: string }[];
  value: string | null;
  onChange: (id: string) => void;
}) {
  if (installations.length === 0) {
    return (
      <p className="text-[11.5px] text-muted-foreground">
        No git installations connected. Connect one in Workspace → Git providers.
      </p>
    );
  }
  return (
    <Select
      value={value ?? ""}
      onValueChange={(v) => v && onChange(v)}
      items={installations.map((row) => ({ label: row.label, value: row.id }))}
    >
      <SelectTrigger className="h-8 text-[12.5px]">
        <SelectValue placeholder="Choose an installation" />
      </SelectTrigger>
      <SelectContent>
        {installations.map((row) => (
          <SelectItem key={row.id} value={row.id} className="text-[12.5px]">
            {row.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/** Repository picker: a searchable Combobox, mirroring the deploy wizard. */
/** Opens the selected repository on its provider. Rendered beside the picker so
 *  "which repo does this build from?" and "take me to it" are the same glance.
 *  Previously the name was shown but there was no way through to the source. */
function RepoSourceLink({ fullName }: { fullName: string }) {
  const onGitlab = isGitlabRef(fullName);
  const href = repoWebUrl(onGitlab ? "gitlab" : "github", fullName);
  if (!href) return null;
  const label = `Open ${fullName} on ${onGitlab ? "GitLab" : "GitHub"}`;
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      title={label}
      aria-label={label}
      className="group inline-flex size-8 shrink-0 items-center justify-center rounded-md border text-muted-foreground transition-colors hover:bg-muted/40 hover:text-foreground"
    >
      <HugeiconsIcon
        icon={onGitlab ? GitlabIcon : GithubIcon}
        strokeWidth={1.8}
        className="size-4"
      />
    </a>
  );
}

export function RepositoryField({
  activeInstallationId,
  isLoading,
  options,
  value,
  onChange,
}: {
  activeInstallationId: string | null;
  isLoading: boolean;
  options: string[];
  value: string;
  onChange: (repo: string) => void;
}) {
  if (activeInstallationId == null) {
    return <p className="text-[11.5px] text-muted-foreground">Pick an installation first.</p>;
  }
  if (isLoading) {
    return (
      <div className="flex h-8 items-center gap-2 rounded-md border bg-muted/20 px-3 text-[12px] text-muted-foreground">
        <Spinner className="size-3.5" />
        Loading repositories…
      </div>
    );
  }
  if (options.length === 0) {
    return (
      <p className="text-[11.5px] text-muted-foreground">
        No repositories accessible for this installation.
      </p>
    );
  }
  return (
    <div className="flex items-center gap-2">
      <div className="min-w-0 flex-1">
        <Combobox items={options} value={value} onValueChange={(v) => v && onChange(v)}>
          <ComboboxInput
            placeholder="Search repositories…"
            className="h-8 font-mono text-[12.5px]"
          />
          <ComboboxContent>
            <ComboboxEmpty>No matching repositories.</ComboboxEmpty>
            <ComboboxList>
              {(fullName: string) => (
                <ComboboxItem key={fullName} value={fullName} className="font-mono text-[12.5px]">
                  {fullName}
                </ComboboxItem>
              )}
            </ComboboxList>
          </ComboboxContent>
        </Combobox>
      </div>
      <RepoSourceLink fullName={value} />
    </div>
  );
}

/** PR-previews opt-in switch row: per service, staged into the manifest like
 *  the rest of the source block. Renders its own full-width row — label + hint
 *  spanning the row with the switch pinned right, the same shape as the build
 *  card's "Single-page app" toggle — rather than sitting in BuildFieldRow's
 *  narrow w-40 label column with the switch floating mid-row.
 *
 *  Previews follow GitHub's pull requests, so a GitLab repo has nothing to
 *  switch on and the row is not there. */
export function PreviewsField({
  repo,
  label,
  hint,
  checked,
  onChange,
}: {
  repo: string;
  label: string;
  hint: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  if (isGitlabRef(repo)) return null;
  return (
    <div className="flex items-center justify-between gap-3 border-b border-border/40 px-3 py-2.5">
      <div className="flex flex-col">
        <span className="text-[12px] text-foreground">{label}</span>
        <span className="text-[11px] text-muted-foreground">{hint}</span>
      </div>
      <Switch checked={checked} onCheckedChange={onChange} />
    </div>
  );
}

/** Host-match preview for the image target: surface which shared credential
 *  the builder will push with (or that none matches), so it's transparent. */
export function RegistryHint({
  image,
  registries,
}: {
  image: string;
  registries: { host: string; displayName: string }[];
}) {
  const { t } = useTranslation();
  const imageHost = image.trim().split("/")[0] ?? "";
  const matched = imageHost ? (registries.find((r) => r.host === imageHost) ?? null) : null;
  if (!imageHost) return null;
  return (
    <p className={`mt-1 text-[11px] ${matched ? "text-muted-foreground" : "text-destructive"}`}>
      {matched
        ? t("resources.source.registryMatched", {
            name: matched.displayName,
            host: matched.host,
          })
        : t("resources.source.registryUnmatched", { host: imageHost })}
    </p>
  );
}
