import { useTranslation } from "react-i18next";

import { InstallStatus, type ProviderData, Row } from "./app-detail";

/** A GitLab has no App: its host, and what its newest access token reaches. */
export function GitlabGeneralTab({ provider }: { provider: ProviderData }) {
  const { t } = useTranslation();
  const inst = provider.installation;
  return (
    <div className="flex flex-col gap-6 rounded-lg border bg-card p-5">
      <dl className="grid gap-x-8 gap-y-4 sm:grid-cols-2">
        <Row label={t("gitProviders.host")} value={provider.host} mono />
        <Row label={t("user.account")} value={inst?.accountLogin ?? "–"} mono />
        <Row label={t("gitProviders.repositories")} value={inst?.repoCount ?? "–"} />
        <Row label="Token expires" value={inst?.tokenExpiresOn ?? "–"} mono />
        <Row
          label={t("deployments.columns.status")}
          value={<InstallStatus provider={provider} />}
        />
      </dl>
    </div>
  );
}
