import { withoutRetiredConfigKeys } from "@opensteer/harness";
import { z } from "zod";

export const MuseHarnessConfigSchema = z.preprocess(
  withoutRetiredConfigKeys([
    "commandTimeoutMs",
    "maxEventBytes",
    "maxEventItems",
    "startupTimeoutMs",
  ]),
  z.strictObject({}),
);

export type MuseHarnessConfig = z.infer<typeof MuseHarnessConfigSchema>;
