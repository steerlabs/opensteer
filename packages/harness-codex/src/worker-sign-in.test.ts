import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resetSignInRenewalsForTest, signInKeeperIntervalMs } from "@opensteer/harness";
import {
  CodexHostSignIn,
  CodexHostSignInError,
  codexHostSignInFailures,
  readCodexHostSignIn,
  readCodexHostTokens,
} from "./worker-sign-in.js";

const directories: string[] = [];
beforeEach(() => resetSignInRenewalsForTest());
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

async function authFile(accessToken: string) {
  const directory = await mkdtemp(join(tmpdir(), "codex-host-"));
  directories.push(directory);
  const file = join(directory, "auth.json");
  await write(file, accessToken);
  return file;
}

function write(file: string, accessToken: string, mode: "chatgpt" | "apikey" = "chatgpt") {
  return writeFile(
    file,
    JSON.stringify({
      auth_mode: mode,
      tokens: { access_token: accessToken, refresh_token: "refresh", account_id: "acct" },
    }),
    { mode: 0o600 },
  );
}

it("reads only the access token and workspace of a ChatGPT sign-in", async () => {
  const file = await authFile("access-1");
  expect(await readCodexHostTokens(file)).toEqual({
    accessToken: "access-1",
    chatgptAccountId: "acct",
    chatgptPlanType: null,
  });
  await write(file, "access-1", "apikey");
  expect(await readCodexHostTokens(file)).toBeUndefined();
  await expect(readCodexHostTokens(join(file, "..", "missing.json"))).resolves.toBeUndefined();
});

it("returns a token the computer already replaced without renewing", async () => {
  const file = await authFile("access-1");
  const renew = vi.fn(async () => undefined);
  const secrets: string[] = [];
  const signIn = new CodexHostSignIn(file, { start: renew }, (value) => secrets.push(value));
  expect((await signIn.current()).accessToken).toBe("access-1");
  await write(file, "access-2");
  expect((await signIn.refreshed()).accessToken).toBe("access-2");
  expect(renew).not.toHaveBeenCalled();
  expect(secrets).toEqual(["access-1", "access-2"]);
});

it("has the computer's Codex renew once for concurrent requests and never writes the file", async () => {
  const file = await authFile("access-1");
  const gate = Promise.withResolvers<void>();
  const renew = vi.fn(async () => {
    await gate.promise;
    await write(file, "access-2");
  });
  const a = new CodexHostSignIn(file, { start: renew }, () => undefined);
  const b = new CodexHostSignIn(file, { start: renew }, () => undefined);
  await Promise.all([a.current(), b.current()]);
  const both = Promise.all([a.refreshed(), b.refreshed()]);
  await vi.waitFor(() => expect(renew).toHaveBeenCalled());
  gate.resolve();
  const [first, second] = await both;
  expect([first.accessToken, second.accessToken]).toEqual(["access-2", "access-2"]);
  expect(renew).toHaveBeenCalledTimes(1);
  expect(JSON.parse(await readFile(file, "utf8")).tokens.refresh_token).toBe("refresh");
});

/** A ChatGPT access token's claims: how long it lived and has left. */
function expiring(name: string, minutesLeft: number, minutesOfLife = 10 * 24 * 60) {
  const exp = Math.floor(Date.now() / 1000) + minutesLeft * 60;
  const claims = Buffer.from(JSON.stringify({ exp, iat: exp - minutesOfLife * 60 }));
  return `header.${claims.toString("base64url")}.${name}`;
}

it("renews a token close to expiry on the computer before lending it", async () => {
  const [old, fresh] = [expiring("old", 30), expiring("fresh", 10 * 24 * 60)];
  const file = await authFile(old);
  const renew = vi.fn(() => write(file, fresh));
  const signIn = new CodexHostSignIn(file, { start: renew }, () => undefined);
  expect((await signIn.current()).accessToken).toBe(fresh);
  expect(renew).toHaveBeenCalledOnce();
  // With time left, or short-lived by design, it is lent as it is.
  for (const token of [fresh, expiring("later", 120), expiring("brief", 40, 60)]) {
    await write(file, token);
    const other = new CodexHostSignIn(file, { start: renew }, () => undefined);
    expect((await other.current()).accessToken).toBe(token);
  }
  expect(renew).toHaveBeenCalledOnce();
});

it("lends a token close to expiry when the computer cannot renew it just now", async () => {
  const old = expiring("old", 30);
  const file = await authFile(old);
  const signIn = new CodexHostSignIn(
    file,
    { start: () => Promise.reject(new Error("offline")) },
    () => undefined,
  );
  expect((await signIn.current()).accessToken).toBe(old);
});

it("never lends a token that has expired", async () => {
  const file = await authFile(expiring("old", -1));
  const signIn = new CodexHostSignIn(file, { start: async () => undefined }, () => undefined);
  await expect(signIn.current()).rejects.toThrow(codexHostSignInFailures.notRenewed.message);
  // Nothing promises that the same thing works a moment later.
  expect(codexHostSignInFailures.notRenewed.message).not.toMatch(/moment|just now|again later/iu);
});

it("renews ahead of expiry while a Run uses the sign-in, so its refresh needs no renewal", async () => {
  vi.useFakeTimers();
  try {
    const [old, fresh] = [expiring("old", 60.25), expiring("fresh", 10 * 24 * 60)];
    const file = await authFile(old);
    const renew = vi.fn(() => write(file, fresh));
    const signIn = new CodexHostSignIn(file, { start: renew }, () => undefined);
    expect((await signIn.current()).accessToken).toBe(old);
    const release = signIn.keepFresh();
    await vi.advanceTimersByTimeAsync(signInKeeperIntervalMs);
    await vi.waitFor(async () =>
      expect((await readCodexHostTokens(file))?.accessToken).toBe(fresh),
    );
    release();
    expect(vi.getTimerCount()).toBe(0);
    expect((await signIn.refreshed()).accessToken).toBe(fresh);
    expect(renew).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it("answers a refresh in its own words before Codex gives up on it, and leaves the renewal running", async () => {
  const file = await authFile("access-1");
  const gate = Promise.withResolvers<void>();
  const renew = vi.fn(async () => {
    await gate.promise;
    await write(file, "access-2");
  });
  const signIn = new CodexHostSignIn(file, { start: renew }, () => undefined);
  await signIn.current();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const settled = vi.fn();
    const refresh = signIn.refreshed().catch((error: unknown) => {
      settled();
      return error;
    });
    await vi.waitFor(() => expect(renew).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(7_000);
    expect(settled).not.toHaveBeenCalled();
    // Codex waits ten seconds, and reading the file can take more than one of them.
    await vi.advanceTimersByTimeAsync(1_000);
    // Only slow: the account's Runs stay on the computer for a minute, not for half an hour.
    expect(await refresh).toMatchObject({
      failure: {
        message: codexHostSignInFailures.notRenewed.message,
        refused: true,
        pauseMs: 60_000,
      },
    });
  } finally {
    vi.useRealTimers();
  }
  // The next request finds what the renewal wrote in the meantime.
  gate.resolve();
  await vi.waitFor(async () =>
    expect((await readCodexHostTokens(file))?.accessToken).toBe("access-2"),
  );
  expect((await signIn.refreshed()).accessToken).toBe("access-2");
  expect(renew).toHaveBeenCalledOnce();
});

it("fails a refresh in Opensteer's words when renewal fails or changes nothing, then waits before trying again", async () => {
  const file = await authFile("access-1");
  const stuck = vi.fn(async () => undefined);
  const signIn = new CodexHostSignIn(file, { start: stuck }, () => undefined);
  await signIn.current();
  await expect(signIn.refreshed()).rejects.toThrow(codexHostSignInFailures.notRenewed.message);
  // A renewal that changed nothing is not tried again for a while, from any Run.
  const other = new CodexHostSignIn(file, { start: stuck }, () => undefined);
  await other.current();
  await expect(other.refreshed()).rejects.toThrow(codexHostSignInFailures.notRenewed.message);
  expect(stuck).toHaveBeenCalledTimes(1);

  const failingFile = await authFile("access-1");
  const failing = new CodexHostSignIn(
    failingFile,
    {
      start: async () => {
        throw new Error("offline with access-1 in its text");
      },
    },
    () => undefined,
  );
  await failing.current();
  const error = await failing.refreshed().catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(CodexHostSignInError);
  expect((error as CodexHostSignInError).failure).toEqual(codexHostSignInFailures.notRenewed);
  expect((error as Error).message).not.toContain("access-1");
  await rm(failingFile);
  await expect(failing.refreshed()).rejects.toThrow(codexHostSignInFailures.signedOut.message);
  for (const failure of Object.values(codexHostSignInFailures))
    expect(failure.message).not.toMatch(/sign out|log out|logout/iu);
});

it("never answers a refresh with a token that has expired, whoever wrote it", async () => {
  const fresh = expiring("fresh", 120);
  const file = await authFile(expiring("lent", 120));
  const renew = vi.fn(() => write(file, fresh));
  const signIn = new CodexHostSignIn(file, { start: renew }, () => undefined);
  await signIn.current();
  // Another than the one lent, and no better.
  await write(file, expiring("other", -1));
  expect((await signIn.refreshed()).accessToken).toBe(fresh);
  expect(renew).toHaveBeenCalledOnce();
  const unrenewed = await authFile(expiring("lent", 120));
  const other = new CodexHostSignIn(unrenewed, { start: async () => undefined }, () => undefined);
  await other.current();
  await write(unrenewed, expiring("other", -1));
  await expect(other.refreshed()).rejects.toMatchObject({
    failure: codexHostSignInFailures.notRenewed,
  });
});

it("never moves a running conversation to another account", async () => {
  const file = await authFile("access-1");
  const renew = vi.fn(async () => undefined);
  const signIn = new CodexHostSignIn(file, { start: renew }, () => undefined);
  expect((await signIn.current()).chatgptAccountId).toBe("acct");
  // Codex asks on behalf of a different account than the Run started with.
  await expect(
    signIn.refreshed({ reason: "unauthorized", previousAccountId: "other" }),
  ).rejects.toThrow(codexHostSignInFailures.otherAccount.message);
  // The computer switched accounts: its newer sign-in is not lent to this Run.
  await writeFile(
    file,
    JSON.stringify({
      auth_mode: "chatgpt",
      tokens: { access_token: "access-2", refresh_token: "refresh", account_id: "other" },
    }),
    { mode: 0o600 },
  );
  await expect(
    signIn.refreshed({ reason: "unauthorized", previousAccountId: "acct" }),
  ).rejects.toThrow(codexHostSignInFailures.otherAccount.message);
  expect(renew).not.toHaveBeenCalled();
  await write(file, "access-3");
  expect(
    (await signIn.refreshed({ reason: "unauthorized", previousAccountId: "acct" })).accessToken,
  ).toBe("access-3");
});

it("reads a sign-in Codex is rewriting again before calling it unreadable", async () => {
  const file = await authFile("access-1");
  const whole = JSON.stringify({
    auth_mode: "chatgpt",
    tokens: { access_token: "access-2", account_id: "acct" },
  });
  await writeFile(file, whole.slice(0, 25), { mode: 0o600 });
  const pauses: number[] = [];
  expect(
    await readCodexHostSignIn(file, async (ms) => {
      pauses.push(ms);
      await writeFile(file, whole, { mode: 0o600 });
    }),
  ).toMatchObject({ state: "signed-in", tokens: { accessToken: "access-2" } });
  expect(pauses).toEqual([50]);
  pauses.length = 0;
  await writeFile(file, whole.slice(0, 25), { mode: 0o600 });
  expect(await readCodexHostSignIn(file, async (ms) => void pauses.push(ms))).toEqual({
    state: "unreadable",
  });
  expect(pauses).toEqual([50, 150, 400]);
  expect(await readCodexHostSignIn(join(file, "..", "missing.json"))).toEqual({
    state: "signed-out",
  });
});
