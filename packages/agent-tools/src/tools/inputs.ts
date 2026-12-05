import { BrowserProfileIdSchema } from "@opensteer/core";

import { z } from "zod";

export const CursorSchema = z.string().trim().min(1).max(2_048);

export const BrowserSessionIdInputSchema = z.string().regex(/^bsn_[0-9a-f-]{36}$/i);
export const BrowserAccessSuggestionInputSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("existing"),
    profileId: BrowserProfileIdSchema,
  }),
  z.strictObject({
    kind: z.literal("new"),
    suggestedName: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .optional()
      .describe("1–2 plain words, e.g. Work or Finance."),
  }),
  z.strictObject({ kind: z.literal("user_choice") }),
]);
export const OperationKeySchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .describe("Retry key; usually omit.");
