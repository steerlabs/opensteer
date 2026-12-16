import type { AccessSetCommand, AccessSetResult } from "@opensteer/protocol";
import type { AccessWriter } from "@opensteer/database";

export type AccessCommand = (
  command: AccessSetCommand,
  writer: AccessWriter,
) => Promise<AccessSetResult>;
