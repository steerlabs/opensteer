import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  includedEnvironment,
  storeIncluded,
  assertIncludedChoice,
  includedError,
} from "./included-ai.js";

it("checks both title and task selections and keeps grant text out of errors", () => {
  const model = { providerId: "opensteer-included", modelId: "claude-haiku-5-5" };
  expect(() => assertIncludedChoice(true, model)).not.toThrow();
  expect(() => assertIncludedChoice(false, model)).toThrow();
  expect(() => assertIncludedChoice(true, { ...model, providerId: "anthropic" })).toThrow();
  expect(() => assertIncludedChoice(true, { ...model, nativeModelId: "other" })).toThrow();
  expect(() => assertIncludedChoice(true, { ...model, modelId: "other" })).toThrow();
  expect(includedError("private body and ticket")).not.toContain("private");
  expect(includedError("private body and ticket")).not.toMatch(/\bwait\b/iu);
  expect(includedError("private body and ticket")).toContain(
    "Sign in with your plan or add an API key",
  );
  expect(includedError("INCLUDED_AI_LIMIT")).toBe("INCLUDED_AI_LIMIT");
  expect(includedError("INCLUDED_AI_ENDED")).toBe("INCLUDED_AI_ENDED");
});

// The private half is discarded. No connection or shared trust store is needed.
function certificate(san = "IP:10.0.0.1", ca = false, subject = "/O=Relay") {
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

it.runIf(process.platform === "linux")(
  "keeps only a rotating grant in a tmpfs Pi profile",
  async () => {
    const profile = "fixture";
    expect(() => includedEnvironment(profile)).toThrow();
    const now = Math.floor(Date.now() / 1000);
    const data = {
      name: "Haiku 5.5 · included",
      model: "claude-haiku-5-5",
      origin: "https://10.0.0.1:4000",
      ca: certificate(),
      token:
        "ia1.cc_00000000-0000-4000-8000-000000000001." +
        now +
        "." +
        (now + 600) +
        "." +
        "a".repeat(43),
    };
    await expect(
      storeIncluded(profile, JSON.stringify({ ...data, model: "other" })),
    ).rejects.toThrow();
    await expect(
      storeIncluded(profile, JSON.stringify({ ...data, origin: "https://example.org" })),
    ).rejects.toThrow();
    await expect(
      storeIncluded(
        profile,
        JSON.stringify({
          ...data,
          token: data.token.replace("." + (now + 600) + ".", "." + (now - 1) + "."),
        }),
      ),
    ).rejects.toThrow();
    for (const ca of [
      certificate("IP:10.0.0.1", true),
      certificate("IP:10.0.0.2"),
      certificate("IP:10.0.0.1,DNS:other.invalid"),
      certificate("IP:10.0.0.1", false, "/CN=other.invalid"),
    ]) {
      await expect(storeIncluded(profile, JSON.stringify({ ...data, ca }))).rejects.toThrow(
        "Invalid included AI lease.",
      );
      expect(() => includedEnvironment(profile)).toThrow();
    }
    await storeIncluded(profile, JSON.stringify(data));
    const env = includedEnvironment(profile);
    expect(env.PI_CODING_AGENT_DIR).toMatch(/^\/dev\/shm\//u);
    const read = (file: string) => readFile(join(env.PI_CODING_AGENT_DIR, file), "utf8");
    expect(await read("relay.pem")).toBe(data.ca);
    expect(await read("auth.json")).toContain(data.token);
    expect(await read("models.json")).not.toContain(data.token);
    expect(await read("models.json")).toContain(data.origin);
    const token = data.token.slice(0, -1) + "b";
    await storeIncluded(profile, JSON.stringify({ ...data, token }));
    expect(await read("auth.json")).toContain(token);
    expect(await read("auth.json")).not.toContain(data.token);
    expect(() => includedEnvironment("some other account")).toThrow();
  },
);
