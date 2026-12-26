import { z } from "zod";
import { companyKeyPattern, type CompanyPlugin } from "./company-rules.js";

/** What of the company's secrets and origins it was last set up with, never the values. */
const provided = z.string().min(1).optional();

export const PluginSourceSchema = z.discriminatedUnion("origin", [
  z.strictObject({
    origin: z.literal("catalog"),
    id: z.string().min(1),
    installed: z.strictObject({ version: z.int().positive(), digest: z.string().min(1) }),
    /**
     * The company gives this one of the catalog's, under `key` in its rules. `own`: the person had
     * it before, so it is theirs again, as it then is, once the company gives it no more.
     */
    company: z
      .strictObject({ key: z.string().regex(companyKeyPattern), own: z.literal(true).optional() })
      .optional(),
    provided,
  }),
  z.strictObject({
    origin: z.literal("company"),
    /** The plugin's key in the company's rules. */
    id: z.string().regex(companyKeyPattern),
    installed: z.strictObject({ version: z.int().positive(), digest: z.string().min(1) }),
    provided,
  }),
  z.looseObject({ origin: z.enum(["agent", "mcp", "openapi", "graphql"]) }),
]);
export type PluginSource = z.infer<typeof PluginSourceSchema>;

/** The company's key of a plugin it gave, from the plugin's source; null for the person's own. */
export function companyPluginKey(source: unknown): string | null {
  const read = PluginSourceSchema.safeParse(source).data;
  if (read?.origin === "company") return read.id;
  return read?.origin === "catalog" ? (read.company?.key ?? null) : null;
}

/**
 * Whether an entry of the rules still gives the plugin that is here under its key. One that only a
 * later version can read says nothing against it.
 */
export function companyGives({ from }: CompanyPlugin, source: PluginSource): boolean {
  if (from.kind === "later") return true;
  return from.kind === "catalog"
    ? source.origin === "catalog" && source.id === from.id
    : source.origin === "company";
}
