/**
 * `ghcr.io` through the workspace's GitHub App rather than a stored credential.
 *
 * A sibling of RegistryCard built from the same shell (registry-card-shell.tsx).
 * What differs is what the card SAYS: there is no row behind this one, so there
 * is nothing to edit or rotate.
 *
 * It says the App covers ghcr.io only when the server saw it read one of the
 * workspace's private images. GitHub supports a classic personal access token
 * for its registry and nothing else outside of Actions, so in every other case
 * the card asks for one, right here, instead of letting a deploy find out.
 */

import { GithubIcon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useTranslation } from "react-i18next";

import { Button } from "@/shared/components/ui/button";

import { RegistryCardShell } from "./registry-card-shell";

export interface GhcrCapabilityView {
  available: boolean;
  reason:
    | "ok"
    | "no-app"
    | "no-installation"
    | "missing-packages-permission"
    | "not-readable"
    | "unproven";
  /** The private image the App was refused or allowed. */
  testedImage: string | null;
  accountLogin: string | null;
  storedCredentialExists: boolean;
}

/**
 * Render only when there is an App whose login a pull would use: not without an
 * installation, and not beside a stored ghcr.io credential, which wins (see
 * `shouldDeriveGhcr`). Drawing both would state two different answers to "what
 * authenticates my pulls".
 */
export function shouldShowDerivedGhcr(capability: GhcrCapabilityView | undefined): boolean {
  if (capability === undefined || capability.storedCredentialExists) return false;
  return capability.reason !== "no-app" && capability.reason !== "no-installation";
}

export function GhcrDerivedCard({
  capability,
  onAddToken,
}: {
  capability: GhcrCapabilityView;
  onAddToken: () => void;
}) {
  const { t } = useTranslation();
  const { available, testedImage } = capability;
  const problem = testedImage
    ? t("registries.ghcr.cannotRead", { image: testedImage })
    : t("registries.ghcr.tokenNeeded");

  return (
    <RegistryCardShell
      monoTitle
      logo={
        <HugeiconsIcon
          icon={GithubIcon}
          strokeWidth={1.5}
          className="size-[18px] text-muted-foreground"
        />
      }
      title="ghcr.io"
      badge={t("registries.ghcr.badge")}
      // The account IS the identity line here, the way `user@host` is on a
      // stored credential. There is no username and no secret to name.
      subtitle={capability.accountLogin ?? t("registries.ghcr.authValue")}
      tone={available ? "ok" : "idle"}
      meta={
        available ? (
          <span>{t("registries.ghcr.nothingToRotate")}</span>
        ) : (
          <span className="text-amber-600 dark:text-amber-500" title={t("registries.ghcr.why")}>
            {problem}
          </span>
        )
      }
      actions={
        available ? undefined : (
          <Button variant="ghost" size="xs" className="text-muted-foreground" onClick={onAddToken}>
            {t("registries.ghcr.addToken")}
          </Button>
        )
      }
    />
  );
}
