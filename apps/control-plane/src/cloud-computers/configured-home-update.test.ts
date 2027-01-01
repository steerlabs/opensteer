import { CloudComputerIdSchema } from "@opensteer/control-plane-protocol";
import { expect, it } from "vitest";
import { loadCloudComputerConfig } from "./config.js";
import { currentHomeRelease, findHomeRelease } from "./home-releases.js";

const practice = CloudComputerIdSchema.parse("cc_00000000-0000-4000-8000-000000000001");
const other = CloudComputerIdSchema.parse("cc_00000000-0000-4000-8000-000000000002");
const unknown = CloudComputerIdSchema.parse("cc_00000000-0000-4000-8000-000000000003");
const build = (version: string, digit: string) => ({
  version,
  installerUrl: `https://example.test/${version}/install`,
  installerSha256: digit.repeat(64),
  images: Object.fromEntries(
    ["host", "runner", "browser-runtime", "browser-egress", "channel-runtime", "gateway"].map(
      (name) => [name, `example.test/${name}@sha256:${digit.repeat(64)}`],
    ),
  ),
});
const before = build("1.2.9", "a");
const next = build("1.2.10", "b");
const restore = { database: "0002_read", postgres: `postgres:18@sha256:${"c".repeat(64)}` };
const first = { computerIds: [practice], release: next, restore };

function settings(release = before, stage?: object) {
  return loadCloudComputerConfig({
    OPENSTEER_CLOUD_COMPUTER_SALES: "closed",
    OPENSTEER_CLOUD_COMPUTER_PROVISIONER_EMAIL: "test@example.iam.gserviceaccount.com",
    OPENSTEER_CLOUD_COMPUTER_DOMAIN: "homes.example.com",
    OPENSTEER_CLOUD_COMPUTER_REGION: "us-central1-a",
    OPENSTEER_CLOUD_COMPUTER_SERVER_TYPE: "e2-standard-4",
    OPENSTEER_CLOUD_COMPUTER_PLAN_NAME: "Personal",
    OPENSTEER_CLOUD_COMPUTER_CURRENCY: "usd",
    OPENSTEER_CLOUD_COMPUTER_PRICE_MINOR: "2900",
    OPENSTEER_CLOUD_COMPUTER_RELEASE_JSON: JSON.stringify(release),
    OPENSTEER_CLOUD_COMPUTER_FIRST_RELEASE_JSON: JSON.stringify(stage),
    OPENSTEER_CLOUD_COMPUTER_PINNED_RESTORE_READ_JSON: JSON.stringify(restore),
  })!;
}

// Only the two reads made by the release chooser. No running Account or database.
function fixture(...held: string[]) {
  return {
    selectFrom(table: string) {
      const values = new Map<string, unknown>();
      return {
        select() {
          return this;
        },
        where(column: string, _op: string, value: unknown) {
          values.set(column, value);
          return this;
        },
        async executeTakeFirst() {
          expect(table).toBe("homeReleases");
          const version = values.get("version");
          return held.includes(String(version)) ? { version } : undefined;
        },
        async execute() {
          expect(table).toBe("cloudComputers");
          const ids = values.get("id") as string[];
          return [practice, other]
            .filter((id) => ids.includes(id))
            .map((id) => ({ id, ownBrowser: id === other }));
        },
      };
    },
  } as unknown as Parameters<typeof findHomeRelease>[0];
}

it("offers the practice update alone until the same build is promoted in Account", async () => {
  const db = fixture();
  const initial = settings();
  const staged = settings(before, first);
  const promoted = settings(next);
  const poll = (config: typeof initial, id: typeof practice) =>
    currentHomeRelease(db, config, { updateFor: id, ownBrowser: false });
  // During replacement either Account copy may answer. The first Home has not finished.
  for (const copy of [initial, staged, initial, staged]) {
    expect(await poll(copy, other)).toEqual(before);
    expect(await currentHomeRelease(db, copy)).toEqual(before);
  }
  expect(await poll(staged, practice)).toEqual(next);
  for (let minute = 0; minute < 15; minute++) {
    expect(await poll(staged, other)).toEqual(before);
    expect(await poll(staged, practice)).toEqual(next);
  }
  // Withdrawing the stage leaves the other Home alone. Promotion follows the operator's checks.
  expect(await poll(initial, other)).toEqual(before);
  for (const copy of [staged, promoted, staged, promoted]) {
    expect(await poll(copy, practice)).toEqual(next);
    expect(await poll(copy, other)).toEqual(copy === promoted ? next : before);
  }
});

it("keeps the pins independent and skips the entire list if a computer is missing", async () => {
  const config = settings(before, first);
  expect(
    await currentHomeRelease(fixture(next.version), config, {
      updateFor: practice,
      ownBrowser: false,
    }),
  ).toEqual(before);
  expect(
    await currentHomeRelease(fixture(before.version), config, {
      updateFor: practice,
      ownBrowser: false,
    }),
  ).toEqual(next);
  expect(
    await findHomeRelease(fixture(before.version), config, { updateFor: other, ownBrowser: false }),
  ).toBeUndefined();
  const missing = settings(before, { ...first, computerIds: [practice, unknown] });
  expect(
    await currentHomeRelease(fixture(), missing, { updateFor: practice, ownBrowser: false }),
  ).toEqual(before);
});

it("requires the list, a newer pin and a compatible restore before staging", () => {
  for (const stage of [
    { ...first, computerIds: [] },
    { ...first, computerIds: ["bad"] },
    { ...first, release: undefined },
    { ...first, release: before },
    { ...first, restore: { ...restore, database: "0003_later" } },
  ]) {
    expect(() => settings(before, stage)).toThrow(/FIRST_RELEASE_JSON/);
  }
});

it("keeps a computer's own browser through staging, and its first boot on the common pin", async () => {
  const db = fixture();
  const common = { ...before, ownBrowser: true };
  const target = { updateFor: practice, ownBrowser: true };
  const incompatible = settings(common, first);
  expect(await currentHomeRelease(db, incompatible, target)).toEqual(common);
  const compatible = { ...next, ownBrowser: true };
  const staged = settings(common, { ...first, release: compatible });
  expect(await currentHomeRelease(db, staged, target)).toEqual(compatible);
  const boot = { id: practice, ownBrowser: true };
  expect(await currentHomeRelease(db, staged, boot)).toEqual(common);
});

it("waits for a build that fits the whole practice list and reports only a usable offer", async () => {
  const db = fixture();
  const both = { ...first, computerIds: [practice, other] };
  const mixed = settings(before, both);
  expect(await findHomeRelease(db, mixed, "practice")).toBeUndefined();
  expect(await currentHomeRelease(db, mixed, { updateFor: practice, ownBrowser: false })).toEqual(
    before,
  );
  const compatible = { ...next, ownBrowser: true };
  const staged = settings(before, { ...both, release: compatible });
  expect(await findHomeRelease(db, staged, "practice")).toEqual(compatible);
  expect(await currentHomeRelease(db, staged, { updateFor: other, ownBrowser: true })).toEqual(
    compatible,
  );
});
