import { execFileSync } from "node:child_process";
import { includedAiModel, includedAiName } from "@opensteer/core";

// The private half is discarded. No connection or shared trust store is needed.
export function relayCertificate(san = "IP:10.0.0.1", ca = false, subject = "/O=Relay") {
  return execFileSync(
    "openssl",
    [
      "req",
      "-new",
      "-x509",
      "-config",
      "/dev/null",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-keyout",
      "/dev/null",
      "-days",
      "1",
      "-subj",
      subject,
      "-addext",
      "basicConstraints=critical,CA:" + (ca ? "TRUE" : "FALSE"),
      "-addext",
      "keyUsage=critical," + (ca ? "keyCertSign" : "digitalSignature"),
      "-addext",
      "subjectAltName=" + san,
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
  );
}

let ca: string | undefined;
/** A key as the Account makes them: good for ten minutes from now. */
export function includedGrant(signature: string) {
  const now = Math.floor(Date.now() / 1000);
  return JSON.stringify({
    name: includedAiName,
    model: includedAiModel,
    origin: "https://10.0.0.1:4000",
    ca: (ca ??= relayCertificate()),
    token: `ia1.cc_00000000-0000-4000-8000-000000000001.${now}.${now + 600}.${signature.repeat(43)}`,
  });
}
