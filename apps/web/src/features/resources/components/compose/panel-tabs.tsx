/**
 * The Settings tab of {@link ComposeResourcePanel}: exposed-services summary
 * and delete. The file lives in ./compose-file-tab, the member list on the
 * Overview tab (stack-overview-tab.tsx).
 */

import type { ProjectSlug } from "@otterdeploy/shared/id";

import { useId, useState } from "react";

import { Delete02Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useTranslation } from "react-i18next";

import { ComposeExposedSummary } from "@/features/resources/components/compose/exposed-summary";
import { StackVolumesChoice } from "@/features/resources/components/compose/stack-volumes-choice";
import { TypedConfirmDialog } from "@/shared/components/typed-confirm-dialog";
import { Button } from "@/shared/components/ui/button";

export function ComposeSettingsTab({
  projectId,
  resourceId,
  orgSlug,
  projectSlug,
  name,
  serviceCount,
  volumeCount,
  onDelete,
  deleting,
}: {
  projectId: string;
  resourceId: string;
  orgSlug: string;
  projectSlug: ProjectSlug;
  name: string;
  serviceCount: number;
  /** Distinct named volumes the stack mounts. Drives the delete dialog's
   *  "also delete its data" choice; 0 hides it. */
  volumeCount: number;
  onDelete: (opts: { keepVolumes: boolean }) => void;
  deleting: boolean;
}) {
  const { t } = useTranslation();
  // Default ON; see StackVolumesChoice for why.
  const [deleteVolumes, setDeleteVolumes] = useState(true);
  const volumesId = useId();
  return (
    <>
      <div className="mb-4">
        <ComposeExposedSummary
          projectId={projectId}
          resourceId={resourceId}
          orgSlug={orgSlug}
          projectSlug={projectSlug}
        />
      </div>
      <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-4">
        <div className="text-[13px] font-semibold text-destructive">
          {t("resources.deleteStack")}
        </div>
        <p className="mt-1 text-[12px] text-muted-foreground">{t("resources.deleteStackBlurb")}</p>
        <TypedConfirmDialog
          trigger={
            <Button
              type="button"
              variant="destructive"
              size="sm"
              className="mt-3"
              disabled={deleting}
            >
              <HugeiconsIcon icon={Delete02Icon} strokeWidth={2} className="size-3.5" />
              {deleting ? t("common.deleting") : t("resources.deleteStack")}
            </Button>
          }
          title={t("resources.deleteStackTitle", { name })}
          description={t("resources.deleteStackDescription", { n: serviceCount })}
          confirmPhrase={name}
          confirmLabel={t("resources.deleteStack")}
          pendingLabel={t("common.deleting")}
          pending={deleting}
          onConfirm={() => onDelete({ keepVolumes: !deleteVolumes })}
        >
          <StackVolumesChoice
            id={volumesId}
            count={volumeCount}
            checked={deleteVolumes}
            onCheckedChange={setDeleteVolumes}
          />
        </TypedConfirmDialog>
      </div>
    </>
  );
}
