// Adapted from T3 Code (MIT): apps/desktop/src/linuxSecretStorage.ts. See THIRD_PARTY_NOTICES.md.

/** Desktops Chromium itself pairs with libsecret. It matches names case-sensitively. */
const libsecretDesktops: ReadonlySet<string> = new Set([
  "Deepin",
  "GNOME",
  "Pantheon",
  "UKUI",
  "Unity",
  "X-Cinnamon",
  "XFCE",
]);
/** Chromium picks a KWallet generation for KDE from KDE_SESSION_VERSION by itself. */
const kdeDesktop = "KDE";
/** Desktops Chromium recognizes and still stores secrets in plain text on. */
const plainTextDesktops: ReadonlySet<string> = new Set(["LXQt"]);

export type LinuxPasswordStore = "gnome-libsecret";

/**
 * The `--password-store` Electron's `safeStorage` needs so it encrypts with the desktop's keyring
 * rather than falling back to plain text: libsecret wherever Chromium would pick nothing (LXQt,
 * Hyprland, Sway, a bare window manager, any desktop it does not know), and null where it already
 * picks a keyring. Chromium stops at the first desktop name it recognizes, and only the exact
 * `XDG_CURRENT_DESKTOP` names count: `DESKTOP_SESSION` and older markers can be stale.
 */
export function linuxPasswordStoreSwitch(
  env: Readonly<Record<string, string | undefined>>,
): LinuxPasswordStore | null {
  for (const entry of (env.XDG_CURRENT_DESKTOP ?? "").split(":")) {
    const name = entry.trim();
    if (name === kdeDesktop || libsecretDesktops.has(name)) return null;
    if (plainTextDesktops.has(name)) return "gnome-libsecret";
  }
  return "gnome-libsecret";
}
