import { z } from "zod";

export const PluginSourceSchema = z.discriminatedUnion("origin", [
  z.strictObject({
    origin: z.literal("catalog"),
    id: z.string().min(1),
    installed: z.strictObject({ version: z.int().positive(), digest: z.string().min(1) }),
  }),
  z.looseObject({ origin: z.enum(["agent", "mcp", "openapi", "graphql"]) }),
]);
export type PluginSource = z.infer<typeof PluginSourceSchema>;
