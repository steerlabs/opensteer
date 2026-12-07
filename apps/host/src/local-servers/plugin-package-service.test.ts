import { pluginSnapshotDigest, readPluginSnapshot } from "@opensteer/agent-plugins";
import { createId } from "@opensteer/core";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { SignedTokenService } from "../identity/host-keys.js";
import { PluginPackageService } from "./plugin-package-service.js";

it("streams only current intact packages to the connected Runner boot until its token expires", async () => {
  const root = await mkdtemp(join(tmpdir(), "package-service-"));
  try {
    const source = join(root, "source");
    await mkdir(source);
    await writeFile(join(source, "sibling.sh"), "echo sibling", { mode: 0o700 });
    const digest = pluginSnapshotDigest(await readPluginSnapshot(source));
    await rename(source, join(root, digest));

    const runnerId = createId("runner");
    const issuedAt = Date.parse("2026-01-01T00:00:00.000Z");
    let now = issuedAt;
    let bootId: string | null = "boot-1";
    let versions = [{ digest }];
    const tokens = new SignedTokenService(
      generateKeyPairSync("ed25519"),
      { deploymentId: createId("deployment"), hostInstanceId: createId("hostInstance") },
      () => now,
    );
    const service = new PluginPackageService({
      snapshotDirectory: root,
      tokens,
      runnerConnected: (id, boot) => id === runnerId && boot === bootId,
      pluginVersions: async () => versions,
    });
    const { token, tokenExpiresAt } = service.issueRunnerSyncToken(runnerId, "boot-1");
    expect(tokenExpiresAt).toBe("2026-01-01T00:15:00.000Z");
    const unavailable = { code: "not_found", message: "That item is unavailable." };
    await expect(service.snapshot(token, "a".repeat(64))).rejects.toMatchObject(unavailable);
    await expect(service.snapshot("invalid", digest)).rejects.toMatchObject(unavailable);
    const runToken = tokens.issue(
      { aud: "opensteer-run-tools", runnerId, runnerBootId: bootId },
      900,
    );
    await expect(service.snapshot(runToken, digest)).rejects.toMatchObject(unavailable);
    const otherRunner = service.issueRunnerSyncToken(createId("runner"), "boot-1").token;
    await expect(service.snapshot(otherRunner, digest)).rejects.toMatchObject(unavailable);

    await expect(service.snapshot(token, digest)).resolves.toEqual([
      { path: "sibling.sh", mode: 0o700, content: Buffer.from("echo sibling").toString("base64") },
    ]);
    versions = [];
    await expect(service.snapshot(token, digest)).rejects.toMatchObject(unavailable);
    versions = [{ digest }];
    bootId = null;
    await expect(service.snapshot(token, digest)).rejects.toMatchObject(unavailable);
    bootId = "boot-2";
    await expect(service.snapshot(token, digest)).rejects.toMatchObject(unavailable);
    bootId = "boot-1";
    now = issuedAt + 15 * 60 * 1_000;
    await expect(service.snapshot(token, digest)).rejects.toMatchObject(unavailable);

    const refreshed = service.issueRunnerSyncToken(runnerId, bootId).token;
    await writeFile(join(root, digest, "sibling.sh"), "echo altered", { mode: 0o700 });
    await expect(service.snapshot(refreshed, digest)).rejects.toMatchObject(unavailable);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
