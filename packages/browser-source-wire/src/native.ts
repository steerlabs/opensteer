import { z } from "zod";
import { maximumBrowserSourceInvitationLength } from "./frozen/index.js";

/**
 * The Opensteer extension's Chrome ID, fixed by the public `key` in its
 * manifest so web pages can detect it and the desktop app's Native Messaging
 * host manifest can restrict access to only this extension.
 */
export const opensteerChromeExtensionId = "oikoblakkddmchfnkdmhfcnljnadohkp";

/** Chrome Native Messaging host name registered by the desktop app on macOS. */
export const opensteerChromeNativeHostName = "com.opensteer.chrome";

/** The single `allowed_origins` entry Chrome enforces for the native host. */
export const opensteerChromeExtensionOrigin = `chrome-extension://${opensteerChromeExtensionId}/`;

/** Maximum request bytes accepted over native messaging / local socket. */
export const chromeNativeMaxRequestBytes = 16 * 1024;

/** Maximum response bytes returned over native messaging / local socket. */
export const chromeNativeMaxResponseBytes = 64 * 1024;

export const ChromeNativeRequestSchema = z.strictObject({
  type: z.literal("connect"),
  version: z.literal(1),
});
export type ChromeNativeRequest = z.infer<typeof ChromeNativeRequestSchema>;

export const ChromeNativeErrorReasonSchema = z.enum([
  "not-running",
  "not-signed-in",
  "not-connected",
  "unavailable",
]);
export type ChromeNativeErrorReason = z.infer<typeof ChromeNativeErrorReasonSchema>;

export const ChromeNativeResponseSchema = z.discriminatedUnion("ok", [
  z.strictObject({
    defaultName: z.string().trim().min(1).max(120).optional(),
    invitation: z.string().min(1).max(maximumBrowserSourceInvitationLength),
    ok: z.literal(true),
  }),
  z.strictObject({
    ok: z.literal(false),
    reason: ChromeNativeErrorReasonSchema,
  }),
]);
export type ChromeNativeResponse = z.infer<typeof ChromeNativeResponseSchema>;
