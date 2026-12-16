import { OpensteerError } from "@opensteer/core";
import type { AccessSetCommand, AccessSetResult } from "@opensteer/protocol";
import type { Transaction } from "kysely";
import type { DatabaseSchema } from "./schema.js";
import type { AccessWriter } from "./access-rule-store.js";

export async function setPluginRule(
  _tx: Transaction<DatabaseSchema>,
  _command: AccessSetCommand,
  _writer: AccessWriter,
): Promise<AccessSetResult> {
  throw new OpensteerError({
    code: "bad_request",
    message: "This Home cannot change installed plugin rules yet.",
  });
}
