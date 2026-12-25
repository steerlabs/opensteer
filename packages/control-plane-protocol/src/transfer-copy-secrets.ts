import { createHmac, hkdfSync } from "node:crypto";
import type { TransferCopyName } from "./main-computer.js";

/** What a transfer's source seals with, and serves for. */
export interface TransferSecrets {
  readonly dataKey: string;
  readonly downloadToken: string;
}

/**
 * The key and the token of one copy alone, made from the transfer's own. Whoever brings a copy over
 * gets these: they open and fetch that copy, and neither another one nor the archive, which holds the
 * database and the credential key.
 */
export function transferCopySecrets(
  secrets: TransferSecrets,
  name: TransferCopyName,
): TransferSecrets {
  const key = hkdfSync(
    "sha256",
    Buffer.from(secrets.dataKey, "base64"),
    Buffer.alloc(0),
    `opensteer-transfer-copy-key-v1:${name}`,
    32,
  );
  const token = createHmac("sha256", secrets.downloadToken)
    .update(`opensteer-transfer-copy-token-v1:${name}`)
    .digest("base64url");
  return { dataKey: Buffer.from(key).toString("base64"), downloadToken: `otd_${token}` };
}
