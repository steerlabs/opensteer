import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { phoneScreensAppId } from "@opensteer/protocol";
import { UiBuildService } from "./ui-build-service.js";

/*
 * Which phone interface's screens the Home serves, and when it stops. What can go wrong:
 * - a read of the active build that fails leaves the screens served before still open;
 * - a read that started before an activation and finished after it decides what is served;
 * - an answer read while the interface changed is handed to a request.
 */

const first = "uib_11111111-1111-4111-8111-111111111111";
const second = "uib_22222222-2222-4222-8222-222222222222";
const layout = {
  version: 1,
  sidebar: [{ id: "s", title: "S", rows: { plugin: "app_x", tool: "t" } }],
};
const row = (buildId: string, activations = 1) => ({
  buildId,
  layout,
  screens: { sizeBytes: 1, bundle: { files: {} } },
  activations,
  platform: "mobile",
  epoch: 1,
  hostApiVersion: 78,
});

/** A database whose reads of the active build answer when, and how, the test says. */
function database() {
  const reads: { resolve: (value: unknown) => void; reject: (error: Error) => void }[] = [];
  const query = {
    select: () => query,
    where: () => query,
    executeTakeFirst: () =>
      new Promise((resolve, reject) => {
        reads.push({ resolve, reject });
      }),
  };
  return { database: { selectFrom: () => query }, reads };
}

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true });
});

async function service() {
  const { database: db, reads } = database();
  const directory = await mkdtemp(join(tmpdir(), "opensteer-ui-screens-"));
  directories.push(directory);
  const ui = new UiBuildService({
    database: db as never,
    dataDirectory: directory,
    files: {} as never,
    pages: {} as never,
  });
  const revoked: string[] = [];
  ui.onScreensRevoked((appId) => revoked.push(appId));
  return { ui, reads, revoked };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

it("revokes the screens it served when the Home can't read which build is active", async () => {
  const { ui, reads, revoked } = await service();
  const serving = ui.screens(phoneScreensAppId(first));
  reads[0]!.resolve(row(first));
  expect(await serving).toMatchObject({ appId: phoneScreensAppId(first), activation: 1 });

  // The interface may have changed, and the read of it fails: nothing stays served.
  ui.changed();
  reads[1]!.reject(new Error("connection lost"));
  await settle();
  expect(revoked).toEqual([phoneScreensAppId(first)]);

  // A request reads again; the same build served again is no second revocation.
  const again = ui.screens(phoneScreensAppId(first));
  reads[2]!.resolve(row(first));
  expect(await again).not.toBeNull();
  expect(revoked).toEqual([phoneScreensAppId(first)]);
});

it("revokes what an earlier read served even when it finishes after the activation's read", async () => {
  const { ui, reads, revoked } = await service();
  // The first read is in flight when another build is made active.
  const early = ui.screens(phoneScreensAppId(first));
  ui.changed();
  expect(reads).toHaveLength(2);
  reads[1]!.resolve(row(second));
  await settle();
  // The older read finishes last, with the build active before: it decides nothing, and the
  // request that waited on it reads the current answer.
  reads[0]!.resolve(row(first));
  expect(await early).toBeNull();
  expect(revoked).toEqual([]);
  expect(await ui.screens(phoneScreensAppId(second))).toMatchObject({
    appId: phoneScreensAppId(second),
  });

  // And the other order: the older read settles first and serves the build active before.
  const { ui: other, reads: otherReads, revoked: otherRevoked } = await service();
  const before = other.screens(phoneScreensAppId(first));
  other.changed();
  otherReads[0]!.resolve(row(first));
  await settle();
  otherReads[1]!.resolve(row(second));
  expect(await before).toBeNull();
  expect(otherRevoked).toEqual([phoneScreensAppId(first)]);
});

it("revokes what a build's earlier activation opened when the same build is activated again", async () => {
  const { ui, reads, revoked } = await service();
  const serving = ui.screens(phoneScreensAppId(first));
  reads[0]!.resolve(row(first, 1));
  expect(await serving).toMatchObject({ activation: 1 });

  // Standard, then the same build again, before the read of Standard has answered: that read is
  // set aside as older, so only the activation count says the build was ever away.
  ui.changed();
  ui.changed();
  expect(reads).toHaveLength(3);
  reads[2]!.resolve(row(first, 2));
  await settle();
  reads[1]!.resolve(undefined);
  await settle();
  expect(revoked).toEqual([phoneScreensAppId(first)]);
  expect(await ui.screens(phoneScreensAppId(first))).toMatchObject({ activation: 2 });
});
