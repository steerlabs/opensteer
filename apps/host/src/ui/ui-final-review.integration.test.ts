import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { unwrapRpcResult } from "@opensteer/client/host";
import {
  hostApiVersion,
  interfaceEpoch,
  minimumHostApiVersion,
} from "@opensteer/deployment-authority";
import { uiBuildStampPath } from "@opensteer/protocol";
import { expect, it } from "vitest";
import { withHome } from "./ui-builds.test-support.js";

/**
 * Final review of the build stamp. docs/plugins-and-custom-ui.md, Compatibility: publishing a
 * build the Home does not serve is refused, "so an earlier build published again does not pass
 * for an updated one". That holds for an interface epoch, which an unstamped build never claims.
 * It does not hold for the Host API minimum: a build with no `opensteer-interface.json` is
 * recorded at the Home's own `hostApiVersion` at the time it is published, so the same old folder
 * published again after the minimum rises is recorded as made for the new API and served. Every
 * custom interface made before the stamp is unstamped, and before the first release every API
 * change raises the minimum.
 */
it("does not serve an unstamped build published again after the Host API minimum rose past it", async () => {
  const release = {
    hostApiVersion,
    minimumHostApiVersion,
    interfaceEpoch,
    sourceRevision: "1".repeat(40),
  };
  await withHome(
    async (host, home) => {
      // A build from before the stamp: the repository's own build wrote none. It is refused.
      await mkdir(join(home, "mine"), { recursive: true });
      await writeFile(join(home, "mine", "index.html"), "<!doctype html><title>Mine</title>");
      const first = await host.api["commands.dispatch"]({
        type: "ui.publish",
        platform: "web",
        path: "mine",
        activate: true,
        idempotencyKey: randomUUID(),
      });
      expect(first, JSON.stringify(first)).toMatchObject({
        ok: false,
        error: { code: "bad_request", message: expect.stringContaining("repository's own build") },
      });

      // A Home update changes the wire: the minimum rises past the build.
      release.hostApiVersion += 1;
      release.minimumHostApiVersion = release.hostApiVersion;
      release.sourceRevision = "2".repeat(40);
      await host.restartHost();
      const before = unwrapRpcResult(await host.api["ui.get"]({})).platforms.web;
      expect(before.active).toBeNull();

      // The agent publishes the same old folder again, rebuilding nothing.
      const again = await host.api["commands.dispatch"]({
        type: "ui.publish",
        platform: "web",
        path: "mine",
        activate: true,
        idempotencyKey: randomUUID(),
      });
      const after = unwrapRpcResult(await host.api["ui.get"]({})).platforms.web;
      // The earlier build does not pass for an updated one: the person stays on the standard
      // interface until a build made for this API is published.
      expect(
        { accepted: again.ok, served: after.active?.compatible ?? false },
        JSON.stringify(again),
      ).toEqual({ accepted: false, served: false });
    },
    { uiRelease: release },
  );
});

/**
 * A stamp is taken at its word with no upper bound: a build made from a later Opensteer than the
 * Home (the agent cloned the newest source rather than the Home's `sourceRevision`) says a Host
 * API version the Home does not have yet, and is served as compatible. Before the stamp every
 * build was recorded at the Home's own version; "a wire change can never leave a broken UI"
 * (docs/plugins-and-custom-ui.md, Compatibility) now depends on the agent's clone.
 */
it("does not serve a build stamped for a later Host API than the Home has", async () => {
  await withHome(async (host, home) => {
    await mkdir(join(home, "ahead"), { recursive: true });
    await writeFile(join(home, "ahead", "index.html"), "<!doctype html><title>Ahead</title>");
    await writeFile(
      join(home, "ahead", uiBuildStampPath),
      JSON.stringify({
        interfaceEpoch,
        hostApiVersion: hostApiVersion + 1,
        sourceRevision: "3".repeat(40),
      }),
    );
    const published = await host.api["commands.dispatch"]({
      type: "ui.publish",
      platform: "web",
      path: "ahead",
      activate: true,
      idempotencyKey: randomUUID(),
    });
    const { active } = unwrapRpcResult(await host.api["ui.get"]({})).platforms.web;
    expect(
      { accepted: published.ok, served: active?.compatible ?? false },
      JSON.stringify(published),
    ).toEqual({ accepted: false, served: false });
  });
});
