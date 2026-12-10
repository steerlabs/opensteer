import { z } from "zod";

export const CursorSchema = z.string().trim().min(1).max(2_048);

export const BrowserSessionIdInputSchema = z.string().regex(/^bsn_[0-9a-f-]{36}$/i);
export const OperationKeySchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .describe("Retry key; usually omit.");
