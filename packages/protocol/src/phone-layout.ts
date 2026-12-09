import { PluginIdSchema } from "@opensteer/core";
import { z } from "zod";

/**
 * A phone interface is a folder: `layout.json`, a small data document naming the plugin read tools
 * whose values are the phone's native surfaces, and the interface's own web screens beside it, as
 * static files. With screens it is code that runs as the person, as the custom web interface is,
 * so it is published and activated under the same rule. The Home validates it as it is published
 * (`ui.publish { platform: "mobile" }`) and serves only versions it reads; the phone draws only
 * versions it reads and says why in Settings when it cannot. Plugins bring the data and the
 * interface's shape (`phone-tree.ts`); the phone draws it with its own components.
 */

/** The layout's file name at the root of the interface's folder. */
export const phoneLayoutFile = "layout.json";

/** The layout versions this tree reads. */
export const phoneLayoutVersions: readonly number[] = [2];
/** The most bytes of a layout file the Home reads. */
export const phoneLayoutMaxBytes = 16 * 1_024;

/**
 * A path in a plugin's page: what `plugins.page.view` opens instead of its root. A path and an
 * optional query, inside the page (no `//`, `.` or `..` segment, no fragment).
 */
export const PluginPagePathSchema = z
  .string()
  .max(1_024)
  .regex(/^\/(?![/\\])[^\s\\#\p{Cc}]*$/u, "A page path starts with / and has no spaces or #")
  .refine(
    (path) =>
      path
        .split("?", 1)[0]!
        .split("/")
        .every((segment) => segment !== "." && segment !== ".."),
    "A page path has no . or .. segment",
  );

/**
 * One native surface: the plugin read tool the phone calls, with `{}`, for the surface's tree. The
 * plugin is the owner's; every tool action in the tree calls a tool of this same plugin.
 */
export const PhoneSurfaceSchema = z.strictObject({
  plugin: PluginIdSchema,
  tool: z
    .string()
    .trim()
    .min(1)
    .max(240)
    .regex(/^\P{Cc}+$/u, "A tool name has no control characters"),
});
export type PhoneSurface = z.infer<typeof PhoneSurfaceSchema>;

export const PhoneLayoutSchema = z.strictObject({
  version: z.literal(2),
  /** The body of the phone's sidebar, between its fixed header and its account footer. */
  sidebar: PhoneSurfaceSchema,
});
export type PhoneLayout = z.infer<typeof PhoneLayoutSchema>;

/**
 * A layout as the wire carries it: any version, so a phone that does not read a newer one still
 * reads the rest of the answer and can say why it shows the standard interface.
 */
export const PhoneLayoutEnvelopeSchema = z
  .object({ version: z.number().int().positive() })
  .catchall(z.json());
export type PhoneLayoutEnvelope = z.infer<typeof PhoneLayoutEnvelopeSchema>;

/** A layout the phone draws, or why it does not: a version this tree does not read. */
export function readPhoneLayout(
  envelope: PhoneLayoutEnvelope,
): { readonly layout: PhoneLayout } | { readonly unreadable: "version" | "invalid" } {
  if (!phoneLayoutVersions.includes(envelope.version)) return { unreadable: "version" };
  const parsed = PhoneLayoutSchema.safeParse(envelope);
  return parsed.success ? { layout: parsed.data } : { unreadable: "invalid" };
}

/**
 * The page id an interface's screens are served under: the build's own, so its origin and storage
 * are shared with no plugin's page and with no other build. Only the active build's are served.
 */
export function phoneScreensAppId(buildId: string): string {
  return `app_${buildId.slice("uib_".length)}`;
}
