import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createId, HarnessIdSchema } from "@opensteer/core";
import {
  profileHarnessProviderStoreScope,
  type HarnessInstanceDefinition,
  type HarnessProviderStoreScope,
} from "@opensteer/harness";
import { afterEach, describe, expect, it } from "vitest";
import {
  existingIsolatedHarnessProviderState,
  prepareHarnessProviderState,
  removeHarnessProviderState,
  type HarnessProviderStateOptions,
} from "./harness-provider-state.js";

const temporaryDirectories: string[] = [];

const sharedScope: HarnessProviderStoreScope = {
  kind: "driver-shared",
  ambientHome: { environmentVariable: "TEST_HOME", relativeHomePath: ".test" },
};

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((path) => rm(path, { force: true, recursive: true })),
  );
});

describe("harness provider state", () => {
  it.each(["ambient", "isolated"] as const)(
    "removes the private %s profile with its additional sign-in",
    async (kind) => {
      const root = await temporaryRoot();
      const profile = definition(kind);
      const options = profileOptions(root);
      const { providerState } = await prepareHarnessProviderState(profile, options);
      const directory = join(root, "harness-profiles", profile.id);
      expect(providerState.profileDirectory).toBe(directory);
      if (process.platform !== "win32") expect((await stat(directory)).mode & 0o777).toBe(0o700);
      const file = join(directory, "additional-sign-in");
      await writeFile(file, "fake", { mode: 0o600 });
      await removeHarnessProviderState(profile, options);
      await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );
  it("gives isolated profiles independent homes and one shared store identity", async () => {
    const root = await temporaryRoot();
    const ambientHome = join(root, "ambient-home");
    const first = definition("isolated");
    const second = definition("isolated");
    const options = ambientOptions(root, ambientHome);
    const { providerState: firstState } = await prepareHarnessProviderState(first, options);
    const { providerState: secondState } = await prepareHarnessProviderState(second, options);

    expect(firstState.providerHomeDirectory).toBe(
      join(root, "harness-profiles", first.id, "provider-home"),
    );
    expect(secondState.providerHomeDirectory).not.toBe(firstState.providerHomeDirectory);
    // Two profiles of one driver resume each other's conversations, which is the
    // whole point of separating credentials from the session store.
    expect(secondState.continuationKey).toBe(firstState.continuationKey);
    expect(secondState.store.directory).toBe(ambientHome);
    expect(firstState.continuationKey).toMatch(/^test:store:[^:]+$/u);
    expect(firstState.continuationKey).not.toContain(root);
    expect(firstState.continuationKey).not.toContain(first.id);
    expect((await stat(ambientMetadataPath(root, ambientHome))).mode & 0o777).toBe(0o600);
    expect((await prepareHarnessProviderState(first, options)).providerState.continuationKey).toBe(
      firstState.continuationKey,
    );
  });

  it("keeps a profile-scoped driver's profiles mutually unresumable", async () => {
    const root = await temporaryRoot();
    const first = definition("isolated");
    const second = definition("isolated");
    const options = profileOptions(root);
    const { providerState: firstState } = await prepareHarnessProviderState(first, options);
    const { providerState: secondState } = await prepareHarnessProviderState(second, options);

    expect(firstState.continuationKey).not.toBe(secondState.continuationKey);
    expect(firstState.store.directory).toBe(firstState.providerHomeDirectory);
  });

  it("makes the ambient provider home the store", async () => {
    const root = await temporaryRoot();
    const ambientHome = join(root, "ambient-codex-home");
    const options = ambientOptions(root, ambientHome);
    const ambient = await prepareHarnessProviderState(definition("ambient"), options);
    const isolated = await prepareHarnessProviderState(definition("isolated"), options);

    expect(ambient.providerState.store.directory).toBe(ambientHome);
    expect(isolated.providerState.store.directory).toBe(ambientHome);
    expect(isolated.providerState.continuationKey).toBe(ambient.providerState.continuationKey);
    // Opensteer's own record never lands inside the person's CLI home.
    await expect(stat(join(ambientHome, "metadata.json"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(stat(ambientMetadataPath(root, ambientHome))).resolves.toBeDefined();
  });

  it("gives each ambient home its own store identity", async () => {
    const root = await temporaryRoot();
    const firstHome = join(root, "ambient-home-one");
    const secondHome = join(root, "ambient-home-two");
    const profile = definition("isolated");
    await mkdir(join(root, "harness-profiles", profile.id), { mode: 0o700, recursive: true });
    await writeFile(
      join(root, "harness-profiles", profile.id, "profile.json"),
      JSON.stringify({ authenticationEpoch: 1, stateId: "one" }),
    );

    const inFirst = await prepareHarnessProviderState(profile, ambientOptions(root, firstHome));
    const inSecond = await prepareHarnessProviderState(profile, ambientOptions(root, secondHome));

    expect(inFirst.supersededContinuationKeys).toEqual(["test:profile-state:one:auth:1"]);
    // A relocated ambient home is a different physical store, so it must not
    // publish the identity the conversations in the previous home answer to.
    expect(inSecond.providerState.continuationKey).not.toBe(inFirst.providerState.continuationKey);
    expect(inSecond.supersededContinuationKeys).toEqual([]);

    const backInFirst = await prepareHarnessProviderState(profile, ambientOptions(root, firstHome));
    expect(backInFirst.providerState.continuationKey).toBe(inFirst.providerState.continuationKey);
    expect(backInFirst.supersededContinuationKeys).toEqual(["test:profile-state:one:auth:1"]);
    await expect(stat(ambientMetadataPath(root, firstHome))).resolves.toBeDefined();
    await expect(stat(ambientMetadataPath(root, secondHome))).resolves.toBeDefined();
  });

  it("adopts a legacy per-profile identity into the store it joins", async () => {
    const root = await temporaryRoot();
    const legacy = definition("isolated");
    const other = definition("isolated");
    const options = ambientOptions(root, join(root, "ambient-home"));
    const legacyMetadata = join(root, "harness-profiles", legacy.id, "profile.json");
    await mkdir(join(root, "harness-profiles", legacy.id), { mode: 0o700, recursive: true });
    await writeFile(
      legacyMetadata,
      JSON.stringify({ authenticationEpoch: 2, lastAccountFingerprint: "a", stateId: "abc" }),
    );

    const adopted = await prepareHarnessProviderState(legacy, options);
    expect(adopted.supersededContinuationKeys).toEqual(["test:profile-state:abc:auth:2"]);
    await expect(stat(legacyMetadata)).rejects.toMatchObject({ code: "ENOENT" });

    // Adoption is recorded once and published by every profile on the store, so
    // a Host can migrate the Threads no matter which profile it hears about.
    const again = await prepareHarnessProviderState(legacy, options);
    expect(again.supersededContinuationKeys).toEqual(["test:profile-state:abc:auth:2"]);
    const sibling = await prepareHarnessProviderState(other, options);
    expect(sibling.supersededContinuationKeys).toEqual(["test:profile-state:abc:auth:2"]);
  });

  it("remembers the names the Host heard a store under when a new enrollment changes them", async () => {
    const root = await temporaryRoot();
    const profile = definition("isolated");
    const options = profileOptions(root);
    const under = (key: string, on = profile) =>
      prepareHarnessProviderState(on, {
        ...options,
        publishAs: (continuationKey) => `${key}:${continuationKey}`,
      });
    // On a computer that keeps its key nothing is given, and nothing more is written.
    await prepareHarnessProviderState(profile, options);
    const [metadata] = (await readdir(root, { recursive: true })).filter((path) =>
      path.endsWith("metadata.json"),
    );
    expect(Object.keys(JSON.parse(await readFile(join(root, metadata!), "utf8")))).toEqual([
      "id",
      "supersededKeys",
    ]);

    const first = await under("first");
    const { continuationKey } = first.providerState;
    expect(first.formerNames).toEqual([]);
    expect((await under("first")).formerNames).toEqual([]);
    // A Run asks for the store too, and publishes nothing.
    expect((await prepareHarnessProviderState(profile, options)).formerNames).toEqual([]);

    const second = await under("second");
    expect(second.providerState.continuationKey).toBe(continuationKey);
    expect(second.formerNames).toEqual([`first:${continuationKey}`]);
    expect((await under("second")).formerNames).toEqual([`first:${continuationKey}`]);
    // An older copy of the folder came back, with the key it had.
    expect((await under("first")).formerNames).toEqual([`second:${continuationKey}`]);

    // Of a store with as many names as it keeps, a new one drops the oldest.
    const kept = Array.from({ length: 32 }, (_, index) => `later-${index}:${continuationKey}`);
    const stored = JSON.parse(await readFile(join(root, metadata!), "utf8"));
    await writeFile(join(root, metadata!), JSON.stringify({ ...stored, names: kept }));
    expect((await under("last")).formerNames).toEqual(kept.slice(1));
  });

  it("keeps a legacy profile record until the store durably owns its key", async () => {
    const root = await temporaryRoot();
    const ambientHome = join(root, "ambient-home");
    const options = ambientOptions(root, ambientHome);
    const legacy = definition("isolated");
    const legacyMetadata = join(root, "harness-profiles", legacy.id, "profile.json");
    await mkdir(join(root, "harness-profiles", legacy.id), { mode: 0o700, recursive: true });
    await writeFile(legacyMetadata, JSON.stringify({ authenticationEpoch: 0, stateId: "late" }));
    // A store already holding every key it may carry cannot adopt another
    // profile, and the profile's own record must survive so nothing is lost.
    await mkdir(dirname(ambientMetadataPath(root, ambientHome)), { mode: 0o700, recursive: true });
    await writeFile(
      ambientMetadataPath(root, ambientHome),
      JSON.stringify({
        id: "full",
        supersededKeys: Array.from({ length: 256 }, (_, index) => `test:profile-state:${index}`),
      }),
    );

    await expect(prepareHarnessProviderState(legacy, options)).rejects.toThrow(
      "cannot adopt any more legacy profiles",
    );
    await expect(stat(legacyMetadata)).resolves.toBeDefined();
  });

  it("removes an isolated profile without touching the CLI home", async () => {
    const root = await temporaryRoot();
    const ambientHome = join(root, "ambient-codex-home");
    const profile = definition("isolated");
    const options = ambientOptions(root, ambientHome);
    const { providerState } = await prepareHarnessProviderState(profile, options);
    const rollout = join(ambientHome, "sessions", "2026", "09", "rollout.jsonl");
    await mkdir(join(ambientHome, "sessions", "2026", "09"), { recursive: true });
    await writeFile(rollout, "kept\n");
    await writeFile(join(ambientHome, "auth.json"), "{}\n");
    await symlinkStoreEntry(providerState.providerHomeDirectory ?? "", ambientHome);

    await removeHarnessProviderState(profile, options);

    await expect(stat(join(root, "harness-profiles", profile.id))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(await readFile(rollout, "utf8")).toBe("kept\n");
    await expect(stat(join(ambientHome, "auth.json"))).resolves.toBeDefined();
  });

  it("refuses a relative ambient home rather than guessing which directory it names", async () => {
    const root = await temporaryRoot();
    const options = {
      ...ambientOptions(root, join(root, "ambient-home")),
      environment: { TEST_HOME: "relative/home" },
    };
    await expect(prepareHarnessProviderState(definition("ambient"), options)).rejects.toThrow(
      "TEST_HOME must be an absolute path",
    );
  });

  it("removes one profile without reaching into the store behind its symlinks", async () => {
    const root = await temporaryRoot();
    const ambientHome = join(root, "ambient-home");
    const retained = definition("isolated");
    const removed = definition("isolated");
    const options = ambientOptions(root, ambientHome);
    const { providerState: retainedState } = await prepareHarnessProviderState(retained, options);
    const { providerState: removedState } = await prepareHarnessProviderState(removed, options);
    const rollout = join(removedState.store.directory, "sessions", "2026", "09", "rollout.jsonl");
    await mkdir(join(removedState.store.directory, "sessions", "2026", "09"), { recursive: true });
    await writeFile(rollout, "kept\n");
    await symlinkStoreEntry(removedState.providerHomeDirectory ?? "", removedState.store.directory);

    expect(await existingIsolatedHarnessProviderState(removed, options)).toBeDefined();
    await removeHarnessProviderState(removed, options);

    await expect(stat(join(root, "harness-profiles", retained.id))).resolves.toBeDefined();
    await expect(stat(join(root, "harness-profiles", removed.id))).rejects.toMatchObject({
      code: "ENOENT",
    });
    // The shared store is what every other profile resumes through.
    expect(await readFile(rollout, "utf8")).toBe("kept\n");
    expect(retainedState.privateStateRoot).toBe(dirname(root));
    await expect(stat(ambientMetadataPath(root, ambientHome))).resolves.toBeDefined();
  });

  it("deletes a profile-scoped store with the profile that owned it", async () => {
    const root = await temporaryRoot();
    const profile = definition("isolated");
    const options = profileOptions(root);
    await prepareHarnessProviderState(profile, options);
    await removeHarnessProviderState(profile, options);

    await expect(
      stat(join(root, "harness-stores", "test", "profiles", profile.id)),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps a profile whose store metadata never landed removable", async () => {
    const root = await temporaryRoot();
    const ambientHome = join(root, "ambient-home");
    const profile = definition("isolated");
    const options = ambientOptions(root, ambientHome);
    await prepareHarnessProviderState(profile, options);
    // A process that died between the mkdir and the first metadata write.
    await rm(ambientMetadataPath(root, ambientHome), { force: true });

    const state = await existingIsolatedHarnessProviderState(profile, options);
    expect(state).toMatchObject({
      continuationKey: expect.stringContaining("unidentified"),
      providerHomeDirectory: join(root, "harness-profiles", profile.id, "provider-home"),
    });
    await removeHarnessProviderState(profile, options);
    await expect(stat(join(root, "harness-profiles", profile.id))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("removes an ambient record without touching the machine's own CLI state", async () => {
    const root = await temporaryRoot();
    const ambientHome = join(root, "ambient-codex-home");
    const profile = definition("ambient");
    const options = ambientOptions(root, ambientHome);
    const { providerState } = await prepareHarnessProviderState(profile, options);
    // The CLI home is the person's own; Opensteer never creates it for them.
    await expect(stat(ambientHome)).rejects.toMatchObject({ code: "ENOENT" });
    await mkdir(ambientHome, { recursive: true });
    await writeFile(join(ambientHome, "auth.json"), "{}\n");

    expect(providerState.providerHomeDirectory).toBeUndefined();
    await removeHarnessProviderState(profile, options);
    await expect(stat(join(root, "harness-profiles", profile.id))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(stat(join(ambientHome, "auth.json"))).resolves.toBeDefined();
  });

  it("refuses a zero-byte store metadata file without replacing it and converges under concurrent starts", async () => {
    const emptyRoot = await temporaryRoot();
    const emptyAmbient = join(emptyRoot, "ambient");
    const emptyMeta = ambientMetadataPath(emptyRoot, emptyAmbient);
    await mkdir(dirname(emptyMeta), { recursive: true, mode: 0o700 });
    await writeFile(emptyMeta, "", { mode: 0o600 });
    await expect(
      prepareHarnessProviderState(definition("isolated"), ambientOptions(emptyRoot, emptyAmbient)),
    ).rejects.toThrow();
    expect(await readFile(emptyMeta, "utf8")).toBe("");

    const raceRoot = await temporaryRoot();
    const raceAmbient = join(raceRoot, "ambient");
    const options = ambientOptions(raceRoot, raceAmbient);
    const [first, second] = await Promise.all([
      prepareHarnessProviderState(definition("isolated"), options),
      prepareHarnessProviderState(definition("isolated"), options),
    ]);
    expect(second.providerState.continuationKey).toBe(first.providerState.continuationKey);
    expect(await readdir(dirname(ambientMetadataPath(raceRoot, raceAmbient)))).toEqual([
      "metadata.json",
    ]);
  });
});

/** The overlay the Codex driver materializes, reproduced for the removal test. */
async function symlinkStoreEntry(providerHome: string, store: string): Promise<void> {
  await symlink(join(store, "sessions"), join(providerHome, "sessions"));
  expect(await readlink(join(providerHome, "sessions"))).toBe(join(store, "sessions"));
}

/** Pins the layout: a person-owned store's record is selected by its directory. */
function ambientMetadataPath(root: string, storeDirectory: string): string {
  const key = createHash("sha256").update(storeDirectory).digest("hex").slice(0, 16);
  return join(root, "harness-stores", "test", "ambient", key, "metadata.json");
}

function ambientOptions(root: string, ambientHome: string): HarnessProviderStateOptions {
  return {
    environment: { TEST_HOME: ambientHome },
    // The Runner's data directory is one level above the state layout it holds.
    privateStateRoot: dirname(root),
    stateDirectory: root,
    storeScope: sharedScope,
  };
}

function profileOptions(root: string): HarnessProviderStateOptions {
  return {
    environment: {},
    privateStateRoot: dirname(root),
    stateDirectory: root,
    storeScope: profileHarnessProviderStoreScope,
  };
}

function definition(stateKind: "ambient" | "isolated"): HarnessInstanceDefinition {
  return {
    config: {},
    driverKind: HarnessIdSchema.parse("test"),
    id: createId("harnessInstance"),
    name: "Test",
    runtimeRevision: 1,
    sourceId: "test",
    stateKind,
  };
}

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "opensteer-harness-profile-test-"));
  temporaryDirectories.push(root);
  return root;
}
