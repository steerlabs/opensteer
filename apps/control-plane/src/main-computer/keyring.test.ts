import { randomBytes } from "node:crypto";
import type { ControlPlaneAccountId } from "@opensteer/control-plane-protocol";
import type { DeploymentId } from "@opensteer/core";
import { describe, expect, it } from "vitest";
import { GoogleKmsBackupKeyring, LocalBackupKeyring, newDataKey } from "./keyring.js";

const context = {
  accountId: `acct_${crypto.randomUUID()}` as ControlPlaneAccountId,
  deploymentId: `dep_${crypto.randomUUID()}` as DeploymentId,
};

describe("backup keyrings", () => {
  it("wraps a data key locally so only the same account and Deployment unwrap it", async () => {
    const keyring = new LocalBackupKeyring(randomBytes(32).toString("base64url"));
    const dataKey = newDataKey();
    const wrapped = await keyring.wrap(dataKey, context);
    expect(wrapped).not.toContain(dataKey.toString("base64url"));
    await expect(keyring.unwrap(wrapped, context)).resolves.toEqual(dataKey);
    await expect(
      keyring.unwrap(wrapped, { ...context, deploymentId: `dep_${crypto.randomUUID()}` as never }),
    ).rejects.toThrow();
    await expect(
      keyring.unwrap(wrapped, { ...context, accountId: `acct_${crypto.randomUUID()}` as never }),
    ).rejects.toThrow();
    await expect(
      new LocalBackupKeyring(randomBytes(32).toString("base64url")).unwrap(wrapped, context),
    ).rejects.toThrow();
  });

  it("refuses a wrapping key that is not 32 canonical base64url bytes", () => {
    expect(() => new LocalBackupKeyring(randomBytes(16).toString("base64url"))).toThrow();
  });

  it("wraps through Cloud KMS with the account and Deployment bound as additional data", async () => {
    const calls: { url: string; body: Record<string, string> | undefined }[] = [];
    const sealed = new Map<string, string>();
    const fakeFetch = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body
        ? (JSON.parse(String(init.body)) as Record<string, string>)
        : undefined;
      calls.push({ url, body });
      if (url.includes("metadata.google.internal")) return Response.json({ access_token: "token" });
      if (url.endsWith(":encrypt")) {
        const ciphertext = randomBytes(48).toString("base64");
        sealed.set(ciphertext, `${body!.plaintext}|${body!.additionalAuthenticatedData}`);
        return Response.json({ ciphertext });
      }
      const [plaintext, aad] = sealed.get(body!.ciphertext!)!.split("|");
      if (aad !== body!.additionalAuthenticatedData) return new Response("", { status: 400 });
      return Response.json({ plaintext });
    }) as typeof fetch;
    const keyName = "projects/opensteer-test/locations/global/keyRings/backups/cryptoKeys/data";
    const keyring = new GoogleKmsBackupKeyring(keyName, { fetch: fakeFetch });
    const dataKey = newDataKey();
    const wrapped = await keyring.wrap(dataKey, context);
    expect(wrapped).toMatch(/^kms1\./u);
    expect(calls[1]!.url).toBe(`https://cloudkms.googleapis.com/v1/${keyName}:encrypt`);
    expect(Buffer.from(calls[1]!.body!.additionalAuthenticatedData!, "base64").toString()).toBe(
      `opensteer-deployment-backup-key-v1\0${context.accountId}\0${context.deploymentId}`,
    );
    await expect(keyring.unwrap(wrapped, context)).resolves.toEqual(dataKey);
    await expect(
      keyring.unwrap(wrapped, { ...context, deploymentId: `dep_${crypto.randomUUID()}` as never }),
    ).rejects.toThrow("Deployment backup key unwrap failed");
  });

  it("names only a Cloud KMS crypto key", () => {
    expect(() => new GoogleKmsBackupKeyring("projects/x")).toThrow();
  });
});
