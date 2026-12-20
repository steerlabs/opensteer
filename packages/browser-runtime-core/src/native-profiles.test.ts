import { BrowserSessionIdSchema, LocalProfileBindingSchema } from "@opensteer/protocol";
import { gate } from "@opensteer/shared/test-support/observation";
import { access, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LocalProfileEngine } from "./browser/backend.js";
import { sessionFilesRoot } from "./browser/session-files.js";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { BrowserRuntime, type BrowserRuntimeOptions, type BrowserOpenTiming } from "./runtime.js";
import { LocalProfileStore } from "./local-profile-store.js";
import { LifecycleLanes } from "./async.js";
import {
  FakeContext,
  FakeLaunchedBrowser,
  FakeIsolatingLauncher,
  FakePage,
  FakeSink,
  FakeTicketVerifier,
  validClaims,
} from "./test-support/fakes.js";

const runtimes: BrowserRuntime[] = [];
const roots: string[] = [];
const profileIo = vi.hoisted(() => ({
  publish: undefined as { destination: string; enter: () => Promise<void> } | undefined,
  remove: undefined as
    { directory: string; enter?: () => Promise<void>; after?: () => Promise<void> } | undefined,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const filesystem = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...filesystem,
    rename: async (...args: Parameters<typeof filesystem.rename>) => {
      if (args[1] === profileIo.publish?.destination) await profileIo.publish.enter();
      return filesystem.rename(...args);
    },
    rm: async (...args: Parameters<typeof filesystem.rm>) => {
      const fault = args[0] === profileIo.remove?.directory ? profileIo.remove : undefined;
      await fault?.enter?.();
      await filesystem.rm(...args);
      await fault?.after?.();
    },
  };
});
afterEach(async () => {
  profileIo.publish = undefined;
  profileIo.remove = undefined;
  for (const runtime of runtimes.splice(0)) await runtime.shutdown();
  for (const root of roots.splice(0)) await rm(root, { force: true, recursive: true });
});
async function fixture(existingRoot?: string) {
  const root = await realpath(
    existingRoot ?? (await mkdtemp(path.join(tmpdir(), "native-runtime-"))),
  );
  if (!existingRoot) roots.push(root);
  const launcher = Object.assign(new FakeIsolatingLauncher(), {
    localProfiles: {
      engine: "chromium",
      createFiles: vi.fn(async () => {}),
      release: vi.fn<LocalProfileEngine["release"]>(async () => "released"),
    } satisfies LocalProfileEngine,
  });
  // The Host records readiness once an opened session is ready.
  const initialized = new Set<number>();
  const verifier = new FakeTicketVerifier();
  const filesRoot = sessionFilesRoot(root);
  const timings: BrowserOpenTiming[] = [];
  const cleanupFailure = vi.fn<NonNullable<BrowserRuntimeOptions["onHostCleanupFailure"]>>();
  const runtime = new BrowserRuntime({
    onHostCleanupFailure: cleanupFailure,
    onOpenTiming: (timing) => timings.push(timing),
    launcher,
    ticketVerifier: verifier,
    localProfiles: { root },
    runtimeId: "runtime_test",
    sessionFilesRoot: filesRoot,
  });
  runtimes.push(runtime);
  await runtime.prepare();
  const storage = runtime.localProfileStorage!;
  const binding = (id: number) =>
    LocalProfileBindingSchema.parse({
      version: 1,
      deploymentId: "dep_00000000-0000-4000-8000-000000000001",
      runnerId: "rnr_00000000-0000-4000-8000-000000000001",
      profileId: `bpr_00000000-0000-4000-8000-${String(id).padStart(12, "0")}`,
      storageInstanceId: storage.storageInstanceId,
      bindingId: `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`,
      engine: "chromium",
    });
  const claims = (profile: number, session: number, initial = false) =>
    validClaims({
      identity: {
        kind: "profile-local",
        binding: binding(profile),
        initialized: initialized.has(profile),
        readyUrl: "http://127.0.0.1:9/ready",
      },
      sessionId: BrowserSessionIdSchema.parse(
        `bsn_00000000-0000-4000-8000-${String(session).padStart(12, "0")}`,
      ),
      ...(initial
        ? {
            initialNavigation: { operationKey: `open-${session}`, url: "https://example.test/" },
          }
        : {}),
    });
  const open = (profile: number, session: number, initial = false, signal?: AbortSignal) => {
    verifier.setClaims(String(session), claims(profile, session, initial));
    return runtime
      .attach(String(session), new FakeSink(), signal ? { signal } : {})
      .then((attachment) => {
        initialized.add(profile);
        return attachment;
      });
  };
  return {
    timings,
    cleanupFailure,
    root,
    runtime,
    launcher,
    initialized,
    verifier,
    claims,
    open,
    binding,
  };
}
describe("native profile runtime", () => {
  it("reopens a native host after its own close rejects and reports the cleanup failure", async () => {
    const f = await fixture();
    const first = new FakeLaunchedBrowser(
      new FakeContext([new FakePage()]),
      new Error("cookie mirror is stopped"),
    );
    vi.spyOn(f.launcher, "launch").mockResolvedValueOnce(first);
    await (await f.open(1, 1)).close();
    first.crash();
    try {
      await vi.waitFor(
        () => expect(first.closeCount, "retired engine never began cleanup").toBe(1),
        { timeout: 1000 },
      );
      await (await f.open(1, 2)).close();
      await vi.waitFor(
        () =>
          expect(f.cleanupFailure, "engine close failure was not reported").toHaveBeenCalledWith({
            kind: "local",
            stage: expect.any(String),
            error: expect.any(AggregateError),
          }),
        { timeout: 1000 },
      );
      await expect(f.runtime.shutdown()).resolves.toBeUndefined();
    } finally {
      vi.spyOn(first, "close").mockResolvedValue();
    }
  });

  it.each(["settles", "stalls", "deleted"] as const)(
    "waits beyond the cleanup waiter while engine close %s",
    async (outcome) => {
      const f = await fixture();
      await (await f.open(1, 1)).close();
      const first = f.launcher.browsersByPartition.get("profile:" + f.binding(1).profileId)!;
      const closing = gate({ label: "engine disposal", deadlineMs: 1000 });
      const close = vi.spyOn(first, "close").mockImplementation(() => closing.enter());
      const cancellation = new AbortController();
      let opening: ReturnType<typeof f.open> | undefined;
      vi.useFakeTimers();
      try {
        first.crash();
        await closing.entered;
        await vi.advanceTimersByTimeAsync(2100);
        opening = f.open(1, 2, false, cancellation.signal);
        const settled = vi.fn();
        void opening.then(settled, settled);
        await vi.waitFor(
          () =>
            expect(
              f.timings.filter((timing) => timing.stage === "lane-wait"),
              "new acquisition never entered its lane",
            ).toHaveLength(2),
          { timeout: 1000 },
        );
        await vi.advanceTimersByTimeAsync(0);
        expect(settled, "acquisition must wait for engine disposal").not.toHaveBeenCalled();
        expect(
          f.cleanupFailure,
          "cleanup timeout must report the retained host",
        ).toHaveBeenCalled();

        expect(close).toHaveBeenCalledOnce();
        if (outcome === "stalls") {
          cancellation.abort();
          await expect(
            withTimeout(opening, 1000, {
              timeoutError: () => new Error("cancelled acquisition deadlocked its own lane"),
            }),
          ).rejects.toThrow();
          expect(f.launcher.launchCount).toBe(1);
          const again = f.open(1, 3);
          const failed = expect(again).rejects.toMatchObject({ code: "conflict", retryable: true });
          await vi.advanceTimersByTimeAsync(18_000);
          await failed;
        }
        const deletion =
          outcome === "deleted"
            ? f.runtime.deleteLocalProfile(f.binding(1), "00000000-0000-4000-8000-000000000008")
            : undefined;
        closing.release();
        if (deletion) {
          await expect(opening).rejects.toThrow(/deleted/);
          await expect(deletion).resolves.toBe("deleted");
          expect(f.launcher.launchCount).toBe(1);
        } else if (outcome === "settles")
          await (
            await withTimeout(opening, 1000, {
              timeoutError: () => new Error("acquisition did not resume after engine disposal"),
            })
          ).close();
        else await (await f.open(1, 4)).close();
        if (!deletion) expect(f.launcher.launchCount).toBe(2);
      } finally {
        closing.release();
        cancellation.abort();
        await opening?.catch(() => undefined);
        vi.useRealTimers();
      }
    },
  );

  it("switches an idle native profile's passkey mode after engine disposal", async () => {
    const f = await fixture();
    await (await f.open(1, 1)).close();
    const first = f.launcher.browsersByPartition.get("profile:" + f.binding(1).profileId)!;
    f.verifier.setClaims("passkeys", { ...f.claims(1, 2), passkeys: 1 });
    const next = await f.runtime.attach("passkeys", new FakeSink(), { passkeys: true });
    expect(first.closeCount).toBe(1);
    expect(f.launcher.launchCount).toBe(2);
    await next.close();
  });

  it("refuses expired signed opening authority before creating native storage", async () => {
    const f = await fixture();
    const claims = f.claims(1, 1, true);
    f.verifier.setClaims("expired", {
      ...claims,
      operationExpiresAt: new Date(Date.now() - 1).toISOString(),
    });
    await expect(f.runtime.attach("expired", new FakeSink())).rejects.toMatchObject({
      reason: "browser-open.timeout",
    });
    expect(f.launcher.localProfiles.createFiles).not.toHaveBeenCalled();
    expect(f.launcher.launchCount).toBe(0);
  });
  it("expires a hung restore, retries the same profile without releasing it, and bounds shutdown", async () => {
    const f = await fixture();
    const entered = Promise.withResolvers<void>();
    const never = new Promise<void>(() => {});
    const launch = f.launcher.launch.bind(f.launcher);
    vi.spyOn(f.launcher, "launch").mockImplementationOnce(async (request, signal) => {
      const browser = await launch(request, signal);
      return Object.assign(browser, {
        profile: {
          ready: () => {
            entered.resolve();
            return never;
          },
          admit: async () => {},
        },
      });
    });
    vi.useFakeTimers();
    const opening = f.open(1, 1);
    const settled = vi.fn();
    void opening.then(settled, settled);
    await entered.promise;
    try {
      const other = await f.open(2, 2);
      await other.close();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(settled, "expired restore must release the profile lane").toHaveBeenCalled();
      await expect(opening).rejects.toThrow();
      await (await f.open(1, 3)).close();
      const stopped = vi.fn();
      const shutdown = f.runtime.shutdown().then(stopped);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(stopped, "shutdown must not join the abandoned restore").toHaveBeenCalled();
      await shutdown;
    } finally {
      vi.useRealTimers();
      // A red regression must not make fixture cleanup join the deliberately hung collaborator.
      if (!settled.mock.calls.length) runtimes.splice(runtimes.indexOf(f.runtime), 1);
    }
  });
  it("does not submit a second blank navigation to an already-created initial page", async () => {
    const f = await fixture();
    const navigation = vi.spyOn(FakePage.prototype, "cdp");
    const claims = f.claims(1, 1);
    f.verifier.setClaims("blank", {
      ...claims,
      initialNavigation: { operationKey: "blank" },
    });
    try {
      const attachment = await f.runtime.attach("blank", new FakeSink(), {});
      expect(attachment.initialPage).toMatchObject({ navigation: "blank" });
      const browser = f.launcher.browsersByPartition.get("profile:" + f.binding(1).profileId)!;
      expect(
        (browser.context.pages()[0] as FakePage).cdpSession.sent.filter(
          (command) => command.method === "Page.navigate",
        ),
      ).toEqual([]);
      await attachment.close();
    } finally {
      navigation.mockRestore();
    }
  });
  it("lets its profile go when its shutdown fails, so the same process can start on it again", async () => {
    const f = await fixture();
    // The browser died under it: closing its engine fails at shutdown.
    const dead = new FakeLaunchedBrowser(new FakeContext([new FakePage()]), new Error("gone"));
    vi.spyOn(f.launcher, "launch").mockResolvedValueOnce(dead);
    await f.open(1, 1);
    try {
      await expect(f.runtime.shutdown()).rejects.toThrow(/could not be closed/);
      await expect(fixture(f.root)).resolves.toBeDefined();
    } finally {
      vi.spyOn(dead, "close").mockResolvedValue();
    }
  });
  it("allows only one runtime to own a storage root", async () => {
    const f = await fixture();
    await expect(fixture(f.root)).rejects.toThrow(/in use/);
  });
  it("retains a live engine's deleted data across logical runtime restarts", async () => {
    const f = await fixture();
    const tab = await f.open(1, 1);
    f.launcher.localProfiles.release.mockResolvedValue("retained-until-exit");
    expect(
      await f.runtime.deleteLocalProfile(f.binding(1), "00000000-0000-4000-8000-000000000007"),
    ).toBe("pending-restart");
    expect(await f.runtime.localProfileInventory()).toEqual([
      expect.objectContaining({ phase: "deleted", erasure: "pending-restart" }),
    ]);
    await tab.close();
    await f.runtime.shutdown();
    const next = await fixture(f.root);
    expect(await next.runtime.localProfileInventory()).toEqual([
      expect.objectContaining({ phase: "deleted", erasure: "pending-restart" }),
    ]);
    await expect(next.open(1, 2)).rejects.toThrow(/deleted/);
    expect(next.launcher.launchCount).toBe(0);
  });
  it("keeps idle native hosts warm without a host count limit", async () => {
    const f = await fixture();
    for (let index = 1; index <= 9; index++) {
      const tab = await f.open(index, index);
      await tab.close();
    }
    expect(f.runtime.health().profileHostCount).toBe(9);
    expect(f.launcher.localProfiles.release).not.toHaveBeenCalled();
  });

  it("attaches session 33 of one profile", async () => {
    const f = await fixture();
    for (let index = 1; index <= 33; index++) await f.open(1, index);
    expect(f.runtime.health()).toMatchObject({ profileHostCount: 1, sessionCount: 33 });
    expect(f.launcher.launchCount).toBe(1);
  });

  it("never starts another browser when an initial start has an uncertain outcome", async () => {
    const f = await fixture();
    f.verifier.setClaims("uncertain", f.claims(1, 1, true));
    const sink = new FakeSink();
    sink.sendServerImplementation = async () => {
      throw new Error("lost attachment response");
    };
    await expect(f.runtime.attach("uncertain", sink, {})).rejects.toThrow();
    await expect(f.runtime.attach("uncertain", new FakeSink(), {})).rejects.toThrow(/outcome/);
    expect(f.launcher.launchCount).toBe(1);
  });

  it("records opaque stage durations for cold and warm opens without browser data", async () => {
    const f = await fixture();
    const first = await f.open(1, 1, true);
    await first.close();
    const warm = await f.open(1, 2, true);
    expect(f.timings.map((timing) => timing.stage)).toEqual([
      "lane-wait",
      "profile-acquire",
      "root-page-ready",
      "navigation-submitted",
      "lane-wait",
      "profile-acquire",
      "root-page-ready",
      "navigation-submitted",
    ]);
    expect(
      f.timings
        .filter((timing) => timing.stage === "profile-acquire")
        .map((timing) => timing.acquisition),
    ).toEqual(["cold", "warm"]);
    expect(new Set(f.timings.map((timing) => timing.correlationId)).size).toBe(2);
    for (const timing of f.timings) {
      expect(timing.elapsedMs).toBeGreaterThanOrEqual(0);
      expect(timing.elapsedSinceStartMs).toBeGreaterThanOrEqual(timing.elapsedMs);
      expect(timing.correlationId).toMatch(/^open-/);
    }
    expect(JSON.stringify(f.timings)).not.toContain("example.test");
    await warm.close();
  });
  it("returns initial readiness before commit and replays the same page", async () => {
    const f = await fixture();
    const first = await f.open(1, 1, true);
    expect(first.initialPage).toMatchObject({ operationKey: "open-1", navigation: "submitted" });
    const browser = f.launcher.browsersByPartition.get("profile:" + f.binding(1).profileId)!;
    expect(browser.context.pages()[0]?.url()).toBe("about:blank");
    const replay = await f.runtime.attach("1", new FakeSink(), {});
    expect(replay.initialPage).toEqual(first.initialPage);
    expect(f.launcher.launchCount).toBe(1);
    expect(browser.context.pages()).toHaveLength(1);
    await first.close();
    expect(f.runtime.health().sessionCount).toBe(1);
    await replay.close();
    expect(f.runtime.health().sessionCount).toBe(0);
  });
  it("never recreates a used profile the Host still reports uninitialized", async () => {
    const f = await fixture();
    await (await f.open(1, 1)).close();
    f.initialized.delete(1);
    const profile = path.join(f.root, "profiles", f.binding(1).profileId);
    await rm(profile, { recursive: true });
    await expect(f.open(1, 2)).rejects.toThrow(/missing/);
    expect(f.launcher.localProfiles.createFiles).toHaveBeenCalledOnce();
    expect(f.launcher.launchCount).toBe(1);
    await expect(access(profile)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("opens a new profile without calling the Host, after its store and receipt are durable", async () => {
    const f = await fixture();
    const fetch = vi.fn(() => {
      throw new Error("The runtime must not call the Host directly.");
    });
    vi.stubGlobal("fetch", fetch);
    const profile = path.join(f.root, "profiles", f.binding(1).profileId);
    const durable = vi.fn();
    const launch = f.launcher.launch.bind(f.launcher);
    vi.spyOn(f.launcher, "launch").mockImplementationOnce(async (request, signal) => {
      await access(path.join(profile, "native", "opensteer.v1.json"));
      await access(path.join(f.root, "created", `${f.binding(1).profileId}.json`));
      durable();
      return launch(request, signal);
    });
    try {
      await (await f.open(1, 1, true)).close();
    } finally {
      vi.unstubAllGlobals();
    }
    expect(durable).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();
  });
  it("tombstones before closing, rejects stale tickets and inventories deletion", async () => {
    const f = await fixture();
    const a = await f.open(1, 1);
    expect(
      await f.runtime.deleteLocalProfile(f.binding(1), "00000000-0000-4000-8000-000000000005"),
    ).toBe("deleted");
    await expect(f.open(1, 2)).rejects.toThrow(/deleted/);
    expect(await f.runtime.localProfileInventory()).toEqual([
      expect.objectContaining({ phase: "deleted", erasure: "deleted" }),
    ]);
    await a.close();
  });
  it("does not acknowledge erasure while its filesystem removal is unfinished", async () => {
    const fixtureState = await fixture();
    await (await fixtureState.open(1, 1)).close();
    const directory = path.join(fixtureState.root, "profiles", fixtureState.binding(1).profileId);
    const removing = gate({ label: "profile directory removal", deadlineMs: 2000 });
    profileIo.remove = { directory, enter: removing.enter };
    const acknowledged = vi.fn();
    const deletion = fixtureState.runtime
      .deleteLocalProfile(fixtureState.binding(1), "00000000-0000-4000-8000-000000000006")
      .then(acknowledged);
    try {
      await removing.entered;
      await access(directory);
      expect(acknowledged).not.toHaveBeenCalled();
      expect(await fixtureState.runtime.localProfileInventory()).toEqual([
        expect.objectContaining({ phase: "deleted", erasure: "pending-restart" }),
      ]);
    } finally {
      removing.release();
      await deletion;
    }
    expect(acknowledged).toHaveBeenCalledWith("deleted");
    await expect(access(directory)).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("drains an already issued profile publication before acknowledging deletion", async () => {
    const fixtureState = await fixture();
    const directory = path.join(fixtureState.root, "profiles", fixtureState.binding(1).profileId);
    const publishing = gate({ label: "native profile publication", deadlineMs: 2000 });
    profileIo.publish = { destination: directory, enter: publishing.enter };
    const provision = LocalProfileStore.prototype.provision;
    let publication: Promise<string> | undefined;
    vi.spyOn(LocalProfileStore.prototype, "provision").mockImplementation(function (
      this: LocalProfileStore,
      ...args
    ) {
      publication = provision.apply(this, args);
      return publication;
    });
    const cancellation = new AbortController();
    const laneOperations = vi.spyOn(LifecycleLanes.prototype, "run");
    const opening = fixtureState.open(1, 1, false, cancellation.signal);
    const refused = expect(opening).rejects.toThrow("cancel native profile opening");
    const acknowledged = vi.fn();
    let deletion: Promise<unknown> | undefined;
    try {
      await publishing.entered;
      cancellation.abort(new Error("cancel native profile opening"));
      await refused;
      const acquisitionSettled = vi.fn();
      void laneOperations.mock.results[0]!.value.then(acquisitionSettled, acquisitionSettled);
      await fixtureState.runtime.localProfileInventory();
      expect(
        acquisitionSettled,
        "Cancellation released the profile lane before its already issued publication finished",
      ).not.toHaveBeenCalled();
      deletion = fixtureState.runtime
        .deleteLocalProfile(fixtureState.binding(1), "00000000-0000-4000-8000-000000000008")
        .then(acknowledged);
      publishing.release();
      await publication;
      await deletion;
      expect(acknowledged).toHaveBeenCalledWith("deleted");
      await expect(access(directory)).rejects.toMatchObject({ code: "ENOENT" });
      expect(fixtureState.launcher.launchCount).toBe(0);
    } finally {
      publishing.release();
      await opening.catch(() => undefined);
      await publication;
      await deletion;
    }
  });
  it.each(["failed", "recreated"] as const)(
    "keeps %s physical erasure pending and retries it without reopening the profile",
    async (fault) => {
      const fixtureState = await fixture();
      await (await fixtureState.open(1, 1)).close();
      const binding = fixtureState.binding(1);
      const directory = path.join(fixtureState.root, "profiles", binding.profileId);
      const deletionId = "00000000-0000-4000-8000-000000000009";
      profileIo.remove = {
        directory,
        ...(fault === "failed"
          ? {
              enter: async () => {
                throw new Error("Injected profile removal failure");
              },
            }
          : {
              after: async () => {
                await mkdir(directory, { recursive: true });
              },
            }),
      };
      await expect(fixtureState.runtime.deleteLocalProfile(binding, deletionId)).rejects.toThrow(
        fault === "failed" ? "Injected profile removal failure" : /still exists after erasure/,
      );
      await access(directory);
      expect(await fixtureState.runtime.localProfileInventory()).toEqual([
        expect.objectContaining({ phase: "deleted", erasure: "pending-restart" }),
      ]);
      await expect(fixtureState.open(1, 2)).rejects.toThrow(/deleted/);
      profileIo.remove = undefined;
      expect(await fixtureState.runtime.deleteLocalProfile(binding, deletionId)).toBe("deleted");
      await expect(access(directory)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  it("tracks readyLocalProfileIds across fresh start, first-open provisioning, deletion, and shutdown", async () => {
    const f = await fixture();
    const changed = vi.fn();
    const stop = f.runtime.onLocalProfilesChanged(changed);
    expect(await f.runtime.readyLocalProfileIds()).toEqual([]);

    const attachment = await f.open(1, 1);
    expect(changed).toHaveBeenCalled();
    expect(await f.runtime.readyLocalProfileIds()).toEqual([f.binding(1).profileId]);
    await attachment.close();

    const beforeDelete = changed.mock.calls.length;
    const deletion = f.runtime.deleteLocalProfile(
      f.binding(1),
      "00000000-0000-4000-8000-000000000011",
    );
    expect(changed.mock.calls.length).toBeGreaterThan(beforeDelete);
    expect(await f.runtime.readyLocalProfileIds()).toEqual([]);
    expect(await deletion).toBe("deleted");

    await f.runtime.shutdown();
    expect(await f.runtime.readyLocalProfileIds()).toEqual([]);
    stop();
  });
});
