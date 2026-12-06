import { withoutRetiredConfigKeys } from "@opensteer/harness";
import { z } from "zod";

export const GrokHarnessConfigSchema = z.preprocess(
  withoutRetiredConfigKeys([
    "commandTimeoutMs",
    "initializeTimeoutMs",
    "maxEventBytes",
    "maxEventItems",
  ]),
  z.strictObject({}),
);

export type GrokHarnessConfig = z.infer<typeof GrokHarnessConfigSchema>;
