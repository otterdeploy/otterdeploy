/**
 * Settings-zone navigation: the Linear-style takeover over
 * `/$orgSlug/{account,workspace,instance}`: Account / Workspace / Instance.
 *
 * Split from `nav-manifest.ts` on the seam that module's own header already
 * describes: two chromes that never coexist. The operational shell and the
 * settings zone are edited independently and have no items in common, so a
 * change to one shouldn't make the other's file longer.
 *
 * Re-exported from `nav-manifest` so existing imports keep working. That
 * module stays the single entry point for navigation.
 */

import type { TranslationKey } from "@otterdeploy/i18n";

import {
  DeviceAccessIcon,
  Download01Icon,
  Key02Icon,
  EarthIcon,
  LockKeyIcon,
  ServerStack01Icon,
  Settings01Icon,
  ShieldKeyIcon,
  UserCircleIcon,
  UserMultipleIcon,
  WebhookIcon,
} from "@hugeicons/core-free-icons";

import type { NavManifestItem } from "./nav-manifest";

/** Settings-zone groups. `label` is required. The rail always shows it. */
export interface SettingsNavGroup {
  label: string;
  /** Optional i18n key for `label`; render with `t(labelI18nKey, label)`. */
  labelI18nKey?: TranslationKey;
  items: readonly NavManifestItem[];
}

export const SETTINGS_NAV: readonly SettingsNavGroup[] = [
  {
    label: "Account",
    labelI18nKey: "nav.groups.account",
    items: [
      {
        title: "Profile",
        i18nKey: "nav.profile",
        to: "/$orgSlug/account",
        icon: UserCircleIcon,
        keywords: ["account", "avatar", "name", "email"],
      },
      {
        title: "Security",
        i18nKey: "nav.security",
        to: "/$orgSlug/account/security",
        icon: ShieldKeyIcon,
        keywords: ["password", "2fa", "two-factor", "totp"],
      },
      {
        title: "Sessions",
        i18nKey: "nav.sessions",
        to: "/$orgSlug/account/sessions",
        icon: DeviceAccessIcon,
        keywords: ["devices", "sign out", "cli", "revoke"],
      },
    ],
  },
  {
    label: "Workspace",
    labelI18nKey: "nav.groups.workspace",
    items: [
      {
        // Base domain + Cloudflare. The path said "general" while the label
        // said Domains; both say Domains now.
        title: "Domains",
        i18nKey: "nav.domains",
        to: "/$orgSlug/workspace/domains",
        icon: Settings01Icon,
        keywords: ["domain", "cloudflare", "workspace settings", "general"],
      },
      {
        title: "Private networking",
        to: "/$orgSlug/workspace/private-networking",
        icon: EarthIcon,
        keywords: [
          "provider",
          "netbird",
          "private networking",
          "vpn",
          "mesh",
          "swarm",
          "reverse proxy",
        ],
      },
      {
        title: "Team",
        i18nKey: "nav.team",
        to: "/$orgSlug/workspace",
        // The workspace index: inviting is the most common reason to open it.
        exact: true,
        icon: UserMultipleIcon,
        keywords: ["members", "invite"],
      },
      // Git providers, Registries and SSH keys live in the operational
      // sidebar's Workspace group. See OPERATIONAL_NAV.
      {
        title: "Single sign-on",
        i18nKey: "nav.sso",
        to: "/$orgSlug/workspace/sso",
        icon: ShieldKeyIcon,
        keywords: ["sso", "saml", "oidc", "okta", "entra", "azure", "identity provider", "idp"],
      },
      {
        title: "API keys",
        i18nKey: "nav.apiKeys",
        to: "/$orgSlug/workspace/api-keys",
        icon: Key02Icon,
        keywords: ["tokens", "access"],
      },
      {
        title: "Webhooks",
        i18nKey: "nav.webhooks",
        to: "/$orgSlug/workspace/webhooks",
        icon: WebhookIcon,
        keywords: ["hmac", "deliveries", "inbound", "events"],
      },
      // Secret providers and Notifications live in OPERATIONAL_NAV →
      // Workspace. Notification transport cards (email provider, Twilio, FCM)
      // were removed outright; per-channel delivery credentials are captured
      // by the channel dialog itself.
    ],
  },
  {
    label: "Instance",
    labelI18nKey: "nav.groups.instance",
    items: [
      {
        // "Instance" says whose config this is (install-wide, not
        // workspace-scoped). The page holds the install itself now; access
        // and migration are their own pages below.
        title: "Instance",
        i18nKey: "nav.instance",
        to: "/$orgSlug/instance",
        exact: true,
        icon: ServerStack01Icon,
        // Every card on this page is backed by the platform-settings router,
        // which is install-admin in its entirety (16 of 16 procedures).
        installAdminOnly: true,
        keywords: [
          "instance",
          "platform",
          "server ip",
          "control plane",
          "acme",
          "updates",
          "general",
        ],
      },
      {
        title: "Access",
        i18nKey: "nav.instanceAccess",
        to: "/$orgSlug/instance/access",
        icon: LockKeyIcon,
        installAdminOnly: true,
        keywords: [
          "sign in",
          "sign-in methods",
          "registration",
          "social",
          "oauth",
          "github",
          "google",
        ],
      },
      {
        title: "Migration",
        i18nKey: "nav.instanceMigration",
        to: "/$orgSlug/instance/migration",
        icon: Download01Icon,
        installAdminOnly: true,
        keywords: ["coolify", "import", "migrate"],
      },
    ],
  },
];
