import { z } from "zod";

export const DesktopUpdateChannelSchema = z.enum(["stable", "beta"]);
export type DesktopUpdateChannel = z.infer<typeof DesktopUpdateChannelSchema>;

export const DesktopUpdateModeSchema = z.enum(["check", "stage", "install"]);
export type DesktopUpdateMode = z.infer<typeof DesktopUpdateModeSchema>;

/**
 * Why this copy cannot update itself. `outside-applications`: a Mac copy that is not in
 * Applications. `linux-package-unsupported`: a Linux copy that is neither the AppImage nor the
 * `.deb`. `policy`: a build whose release carries no update feed. `development`: a source or
 * unpackaged run. `unsupported`: a platform without self-updating releases.
 */
export const DesktopUpdateUnavailableReasonSchema = z.enum([
  "outside-applications",
  "linux-package-unsupported",
  "policy",
  "development",
  "unsupported",
]);
export type DesktopUpdateUnavailableReason = z.infer<typeof DesktopUpdateUnavailableReasonSchema>;

/**
 * The account's main computer this copy follows: other computers on an account keep the main
 * computer's channel and version, and never run ahead of it.
 */
export const DesktopUpdateFollowsSchema = z.object({
  /** The main computer's name. */
  name: z.string().trim().min(1).max(200),
  /** Its Opensteer version as last read; null until read. */
  version: z.string().min(1).max(64).nullable(),
  /** This copy against it; `unknown` until its version is read. */
  relation: z.enum(["matched", "behind", "ahead", "unknown"]).catch("unknown"),
  /** Whether the last read reached it. */
  reachable: z.boolean(),
});
export type DesktopUpdateFollows = z.infer<typeof DesktopUpdateFollowsSchema>;

export const DesktopUpdateStateSchema = z.object({
  /** `unavailable`: this copy cannot update itself, as outside Applications. */
  status: z.enum([
    "unavailable",
    "idle",
    "checking",
    "up-to-date",
    "ahead",
    "available",
    "downloading",
    "downloaded",
    "error",
  ]),
  reservedBy: z.enum(["local", "remote"]).nullable().optional(),
  /** Why automatic updates are unavailable when `status === "unavailable"`; a reason a newer
   * desktop adds reads as `unsupported` here. */
  unavailableReason: DesktopUpdateUnavailableReasonSchema.catch("unsupported")
    .nullable()
    .optional(),
  channel: DesktopUpdateChannelSchema,
  latestVersion: z.string().min(1).max(64).nullable(),
  currentVersion: z.string().min(1).max(64),
  /** The newer version on offer, from `available` through `downloaded`, and after its download failed. */
  availableVersion: z.string().min(1).max(64).nullable(),
  /** Whole percent while `downloading`. */
  downloadPercent: z.number().int().min(0).max(100).nullable(),
  /** With `error`: whether the check or the download failed. */
  failed: z.enum(["check", "download"]).nullable(),
  /** With `downloaded`: a restart was asked for, and the update is unpacked before the app closes. */
  preparing: z.boolean().optional(),
  /** The update the last restart was for, when this launch is still the old version. */
  notAppliedVersion: z.string().min(1).max(64).nullable().optional(),
  /** Set on a computer that follows the account's main computer; the main computer's own state
   * never carries it. */
  follows: DesktopUpdateFollowsSchema.nullable().optional(),
});
export type DesktopUpdateState = z.infer<typeof DesktopUpdateStateSchema>;

export function resolveDesktopAppBranding(version: string): {
  displayName: string;
  track: "beta" | "stable";
} {
  const track = version.endsWith("-insider") ? "beta" : "stable";
  return { displayName: track === "beta" ? "Opensteer (Beta)" : "Opensteer", track };
}
