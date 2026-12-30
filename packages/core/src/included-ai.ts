import { z } from "zod";

// Distinguish who pays in every saved default, even for the same native model.
export const includedAiProvider = "opensteer-included";
export const includedAiName = "Haiku 5.5 · included";
export const includedAiModel = "claude-haiku-5-5";
export const IncludedEndpoint = z.strictObject({
  origin: z
    .string()
    .regex(/^https:\/\/(?:10\.\d+|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.\d+\.\d+:4000$/u)
    .refine((value) => {
      try {
        return new URL(value).origin === value;
      } catch {
        return false;
      }
    }),
  ca: z
    .string()
    .max(8192)
    .regex(
      /^-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+\r?\n-----END CERTIFICATE-----\s*$/u,
    ),
});
export const IncludedGrant = IncludedEndpoint.extend({
  name: z.literal(includedAiName),
  model: z.literal(includedAiModel),
  token: z.string().regex(/^ia1\.cc_[a-f0-9-]{36}\.\d{10}\.\d{10}\.[\w-]{43}$/u),
});
