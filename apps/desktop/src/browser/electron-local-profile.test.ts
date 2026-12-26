import { createId } from "@opensteer/core";
import { LocalProfileBindingSchema } from "@opensteer/protocol";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

interface JarCookie {
  readonly value: string;
  readonly session: boolean;
}

const electron = vi.hoisted(() => ({
  cookies: undefined as unknown as EventEmitter & { flushStore(): Promise<void> },
  jar: [] as unknown[],
  reads: 0,
}));

vi.mock("electron", () => ({
  app: { on: vi.fn(), getPath: () => "/unused" },
  safeStorage: {
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => "gnome_libsecret",
    encryptStringAsync: async (text: string) => Buffer.from(text),
    decryptStringAsync: async (text: Buffer) => ({
      result: text.toString(),
      shouldReEncrypt: false,
    }),
  },
  session: { fromPath: () => ({ cookies: electron.cookies }) },
  WebContentsView: class {
    readonly webContents = {
      close: () => undefined,
      isDestroyed: () => false,
      debugger: {
        attach: () => undefined,
        sendCommand: async (method: string) => {
          if (method !== "Network.getAllCookies") return {};
          electron.reads++;
          return { cookies: electron.jar };
        },
      },
    };
  },
}));
vi.mock("./profile-extensions.js", () => ({
  extensionPreloadPaths: () => [],
  ProfileExtensions: {
    for: () => ({ ready: async () => undefined, close: async () => undefined }),
  },
}));

const { acquireElectronLocalProfile, createEmptySessionCookieMirror, releaseElectronLocalProfile } =
  await import("./electron-local-profile.js");

let root = "";
let directory = "";
let stored: JarCookie | null = null;

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "opensteer-profile-cookies-")));
  electron.cookies = Object.assign(new EventEmitter(), { flushStore: async () => undefined });
  electron.jar = [];
  stored = null;
  const binding = LocalProfileBindingSchema.parse({
    version: 1,
    deploymentId: createId("deployment"),
    profileId: createId("browserProfile"),
    runnerId: createId("runner"),
    storageInstanceId: randomUUID(),
    bindingId: randomUUID(),
    engine: "electron",
  });
  directory = path.join(root, "profiles", binding.profileId, "native");
  await mkdir(directory, { recursive: true });
  await createEmptySessionCookieMirror(
    path.dirname(directory),
    binding,
    new AbortController().signal,
  );
  await acquireElectronLocalProfile({ root, directory, binding, configure: () => {} }).ready();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  electron.reads = 0;
});

afterEach(async () => {
  vi.useRealTimers();
  await acquired().catch(() => undefined);
  await rm(root, { force: true, recursive: true });
});

const acquired = () => releaseElectronLocalProfile(directory);

/** Changes the jar and tells of it as Chromium does: what was there goes, then what is new comes. */
function become(next: JarCookie | null, cause = "explicit"): void {
  if (stored)
    electron.cookies.emit(
      "changed",
      {},
      { name: "sid", ...stored },
      next ? "overwrite" : cause,
      true,
    );
  stored = next;
  electron.jar = next
    ? [
        {
          name: "sid",
          ...next,
          domain: "site.test",
          path: "/",
          secure: true,
          httpOnly: true,
          expires: next.session ? -1 : 9_999_999_999,
          priority: "Medium",
          sourceScheme: "Secure",
          sourcePort: 443,
        },
      ]
    : [];
  if (next) electron.cookies.emit("changed", {}, { name: "sid", ...next }, "inserted", false);
}

const none = null;
const session = { value: "one", session: true };
const persistent = { value: "one", session: false };

it.each<[string, JarCookie | null, JarCookie | null, string?]>([
  ["is set", none, session],
  ["changes", session, { ...session, value: "two" }],
  ["is deleted", session, none],
  ["is replaced by an expired one", session, none, "expired-overwrite"],
  ["is pushed out by other cookies", session, none, "evicted"],
  ["becomes persistent with the same value", session, persistent],
  ["becomes persistent with another value", session, { ...persistent, value: "two" }],
  ["was persistent with the same value", persistent, session],
  ["was persistent with another value", { ...persistent, value: "two" }, session],
])("reads the jar once when a session cookie %s", async (_name, before, after, cause) => {
  become(before);
  await vi.advanceTimersByTimeAsync(1_000);
  await vi.waitFor(() => expect(electron.reads).toBe(before?.session ? 1 : 0));
  electron.reads = 0;
  become(after, cause);
  await vi.advanceTimersByTimeAsync(1_000);
  await vi.waitFor(() => expect(electron.reads).toBe(1));
});

it("never reads the jar for persistent cookies, however often they change", async () => {
  for (let second = 0; second < 3_600; second++) {
    become({ ...persistent, value: String(second) });
    await vi.advanceTimersByTimeAsync(1_000);
  }
  become(none, "expired");
  await vi.advanceTimersByTimeAsync(1_000);
  expect(electron.reads).toBe(0);
});

it("stops listening when the profile is released", async () => {
  expect(electron.cookies.listenerCount("changed")).toBe(1);
  vi.useRealTimers();
  await acquired().catch(() => undefined);
  expect(electron.cookies.listenerCount("changed")).toBe(0);
});
