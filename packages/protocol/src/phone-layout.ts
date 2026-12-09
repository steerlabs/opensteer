import { IsoDateTimeSchema, PluginIdSchema, ThreadIdSchema } from "@opensteer/core";
import { z } from "zod";

/**
 * A phone interface is a folder: `layout.json`, a small data document that adds native sections to
 * the phone's fixed frame, and the interface's own web screens beside it, as static files. With
 * screens it is code that runs as the person, as the custom web interface is, so it is published
 * and activated under the same rule. The Home validates it as it is published
 * (`ui.publish { platform: "mobile" }`) and serves only versions it reads; the phone draws only
 * versions it reads and says why in Settings when it cannot. Plugins bring the data; the
 * interface owns its looks.
 *
 * A section names a plugin tool that returns rows, and may name the screen a tapped row opens.
 * Rows are untrusted data, so they are bounded and validated here, once, by the phone; a section
 * that fails shows a quiet line of its own.
 */

/** The layout's file name at the root of the interface's folder. */
export const phoneLayoutFile = "layout.json";

/** The layout versions this tree reads. */
export const phoneLayoutVersions: readonly number[] = [1];
/** The most bytes of a layout file the Home reads. */
export const phoneLayoutMaxBytes = 16 * 1_024;
export const phoneLayoutSectionsMax = 8;
export const phoneLayoutRowsMax = 50;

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

const sectionId = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,39}$/u, "A section id is lowercase letters, digits and -");
const toolName = z.string().min(1).max(240);

export const PhoneLayoutSectionSchema = z.strictObject({
  id: sectionId,
  title: z.string().trim().min(1).max(60),
  /** The plugin read tool the phone calls, with `{}`, for the section's rows. */
  rows: z.strictObject({ plugin: PluginIdSchema, tool: toolName }),
  /**
   * The screen of this interface a tapped row opens, with the row's id as its `row` query
   * parameter. Without it, a row opens what it names itself, if anything.
   */
  open: z.strictObject({ screen: PluginPagePathSchema }).exactOptional(),
});
export type PhoneLayoutSection = z.infer<typeof PhoneLayoutSectionSchema>;

export const PhoneLayoutSchema = z.strictObject({
  version: z.literal(1),
  /** Sections drawn natively in the phone's sidebar, below Tasks, in this order. */
  sidebar: z
    .array(PhoneLayoutSectionSchema)
    .min(1)
    .max(phoneLayoutSectionsMax)
    .refine(
      (sections) => new Set(sections.map(({ id }) => id)).size === sections.length,
      "Each section has its own id",
    ),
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

/**
 * What a row itself opens, in a section that names no screen: its own plugin's page at a path, an
 * Opensteer task, or a link. A plugin never picks a screen: the layout does.
 */
export const PhoneLayoutOpenSchema = z.union([
  z.strictObject({ page: z.strictObject({ path: PluginPagePathSchema }) }),
  z.strictObject({ task: ThreadIdSchema }),
  z.strictObject({ url: z.url({ protocol: /^https$/u }).max(2_048) }),
]);
export type PhoneLayoutOpen = z.infer<typeof PhoneLayoutOpenSchema>;

/** One row: data only, drawn with the phone's own row. Fields it does not know are dropped. */
export const PhoneLayoutRowSchema = z.object({
  id: z.string().min(1).max(200),
  title: z.string().trim().min(1).max(200),
  subtitle: z.string().max(300).optional(),
  status: z.enum(["working", "needs-you", "ready", "failed", "done"]).optional(),
  /** A short mark at the row's end, such as a count. */
  badge: z.string().trim().min(1).max(12).optional(),
  time: IsoDateTimeSchema.optional(),
  open: PhoneLayoutOpenSchema.optional(),
});
export type PhoneLayoutRow = z.infer<typeof PhoneLayoutRowSchema>;

/** What a section's tool returns as its value. */
export const PhoneLayoutRowsSchema = z.object({
  rows: z
    .array(PhoneLayoutRowSchema)
    .max(phoneLayoutRowsMax)
    .refine((rows) => new Set(rows.map(({ id }) => id)).size === rows.length, "Row ids repeat"),
});
export type PhoneLayoutRows = z.infer<typeof PhoneLayoutRowsSchema>;

/**
 * The rows a section draws from its tool's value: each row that reads as one, in order, up to
 * `phoneLayoutRowsMax`, and the first of rows sharing an id. A row that does not read is left out,
 * not the section: the section is unreadable (null) only when the value has no `rows` list.
 */
export function readPhoneLayoutRows(value: unknown): PhoneLayoutRows | null {
  const answer = z.object({ rows: z.array(z.unknown()) }).safeParse(value);
  if (!answer.success) return null;
  const rows: PhoneLayoutRow[] = [];
  const ids = new Set<string>();
  for (const candidate of answer.data.rows) {
    if (rows.length === phoneLayoutRowsMax) break;
    const row = PhoneLayoutRowSchema.safeParse(candidate);
    if (!row.success || ids.has(row.data.id)) continue;
    ids.add(row.data.id);
    rows.push(row.data);
  }
  return { rows };
}

/** A layout the phone draws, or why it does not: a version this tree does not read. */
export function readPhoneLayout(
  envelope: PhoneLayoutEnvelope,
): { readonly layout: PhoneLayout } | { readonly unreadable: "version" | "invalid" } {
  if (!phoneLayoutVersions.includes(envelope.version)) return { unreadable: "version" };
  const parsed = PhoneLayoutSchema.safeParse(envelope);
  return parsed.success ? { layout: parsed.data } : { unreadable: "invalid" };
}

/** The screen a section's row opens: its path, with the row's id as the `row` query parameter. */
export function phoneScreenPath(screen: string, rowId: string): string {
  return `${screen}${screen.includes("?") ? "&" : "?"}row=${encodeURIComponent(rowId)}`;
}

/**
 * The page id an interface's screens are served under: the build's own, so its origin and storage
 * are shared with no plugin's page and with no other build. Only the active build's are served.
 */
export function phoneScreensAppId(buildId: string): string {
  return `app_${buildId.slice("uib_".length)}`;
}
