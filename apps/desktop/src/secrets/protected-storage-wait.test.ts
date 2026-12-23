import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { QuitQuestion } from "../app/quit-question.js";
import type { DesktopSecretCryptography } from "./protected-json-file.js";
import { waitForProtectedStorage } from "./protected-storage-wait.js";
import { VerifiedDesktopSecretCryptography } from "./verified-secret-cryptography.js";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

/** Electron's `safeStorage` while macOS holds the key: every call waits on the one read. */
function electronStorage() {
  const key = Promise.withResolvers<void>();
  const cryptography: DesktopSecretCryptography = {
    // Electron answers true once ready, whatever became of the key.
    isAsyncEncryptionAvailable: () => key.promise.then(() => true).catch(() => true),
    encryptStringAsync: async (text) => (await key.promise, Buffer.from(text)),
    decryptStringAsync: async (bytes) => (
      await key.promise,
      { result: bytes.toString(), shouldReEncrypt: false }
    ),
    getSelectedStorageBackend: () => "keychain",
  };
  key.promise.catch(() => undefined);
  return { key, storage: new VerifiedDesktopSecretCryptography(cryptography) };
}

function start(input: { readonly inSight?: boolean } = {}) {
  const { key, storage } = electronStorage();
  const answer = Promise.withResolvers<boolean>();
  const shutdown = new AbortController();
  const dismissed = vi.fn();
  const ask = vi.fn((_question: QuitQuestion, signal: AbortSignal) => {
    signal.addEventListener("abort", dismissed, { once: true });
    return answer.promise;
  });
  const quit = vi.fn();
  const log = vi.fn();
  const settled = vi.fn();
  const host = new EventEmitter() as unknown as NodeJS.Process;
  const kill = vi.fn(() => true);
  const waiting = waitForProtectedStorage({
    available: () => storage.isAsyncEncryptionAvailable(),
    ask,
    inSight: () => input.inSight ?? true,
    quit,
    log,
    process: Object.assign(host, { kill, pid: 4242, platform: "darwin" as const }),
    signal: shutdown.signal,
  }).then(settled);
  return {
    answer,
    ask,
    dismissed,
    host,
    key,
    kill,
    log,
    quit,
    settled,
    shutdown,
    storage,
    waiting,
  };
}

it("never turns a late keychain into a refusal", async () => {
  const run = start();
  // The keychain service was throttled to 22 s on the day this broke; a person can take longer.
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  // Failure mode: a time limit answers for macOS and the app starts without its secrets.
  expect(run.settled).not.toHaveBeenCalled();

  run.key.resolve();
  await run.waiting;
  await expect(run.storage.isAsyncEncryptionAvailable()).resolves.toBe(true);
  expect(run.log).toHaveBeenLastCalledWith("desktop.protected-storage.answered", {
    available: true,
    elapsedMs: 600_000,
  });
});

it("says nothing when the keychain simply answers", async () => {
  const run = start();
  run.key.resolve();
  await run.waiting;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(run.ask).not.toHaveBeenCalled();
});

it("says what it waits for, and takes that away when the keychain answers", async () => {
  const run = start();
  await vi.advanceTimersByTimeAsync(3_000);
  expect(run.ask).toHaveBeenCalledOnce();
  expect(run.ask.mock.calls[0]![0]).toEqual({
    message: "Waiting for your Mac’s keychain",
    detail:
      "Opensteer opens by itself as soon as it answers. If you’re asked for your password, enter it and choose Always Allow.",
    cancel: "Keep Waiting",
  });
  expect(run.dismissed).not.toHaveBeenCalled();
  run.key.resolve();
  await run.waiting;
  expect(run.dismissed).toHaveBeenCalledOnce();
  expect(run.quit).not.toHaveBeenCalled();
});

it("quits when the person would rather not wait", async () => {
  const run = start();
  await vi.advanceTimersByTimeAsync(3_000);
  run.answer.resolve(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(run.quit).toHaveBeenCalledOnce();
});

it("ends the process at once when it quits while the key is still being read", async () => {
  const run = start();
  run.host.emit("exit", 0);
  // Failure mode: Chromium waits for the read, and a process with no window stays until macOS answers.
  expect(run.kill).toHaveBeenCalledWith(4242, "SIGKILL");
  run.key.resolve();
  await run.waiting;
});

it("leaves an ordinary quit alone once the key is in", async () => {
  const run = start();
  run.key.resolve();
  await run.waiting;
  run.host.emit("exit", 0);
  expect(run.kill).not.toHaveBeenCalled();
});

it("shows nothing from an app opened out of sight", async () => {
  const run = start({ inSight: false });
  await vi.advanceTimersByTimeAsync(60_000);
  run.key.resolve();
  await run.waiting;
  expect(run.ask).not.toHaveBeenCalled();
});

it("goes on without the key once macOS refuses it", async () => {
  const run = start();
  run.key.reject(new Error("errSecAuthFailed"));
  await run.waiting;
  expect(run.log).toHaveBeenLastCalledWith("desktop.protected-storage.answered", {
    available: false,
    elapsedMs: 0,
  });
});
