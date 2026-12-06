import { createId, AuthSessionIdSchema, DeploymentIdSchema, UserIdSchema } from "@opensteer/core";
import type { AuthenticatedSession } from "@opensteer/core";
import type { SessionExchangeResponse } from "@opensteer/protocol";
import { describe, expect, it } from "vitest";
import { MemorySecureStore } from "../platform/memory-secure-store.js";
import { createSecureRecordStore } from "../platform/secure-record-store.js";
import { signInStorage } from "../platform/sign-in-storage.js";
import {
  createPersonalSessionStore,
  personalSessionFrom,
  type PersonalRemoteSession,
} from "./personal-session-store.js";

const deploymentId = DeploymentIdSchema.parse("dep_0192f4a1-1111-4000-8000-000000000001");
const token = `${"A".repeat(43)}.${"B".repeat(43)}=`;

const authenticatedSession: AuthenticatedSession = {
  absoluteExpiresAt: "2026-09-21T00:00:00.000Z",
  createdAt: "2026-09-14T00:00:00.000Z",
  expiresAt: "2026-09-15T00:00:00.000Z",
  id: AuthSessionIdSchema.parse("ses_0192f4a1-4444-4000-8000-000000000004"),
  user: {
    disabledAt: null,
    displayName: "Alex",
    email: "person@example.com",
    emailVerified: true,
    id: UserIdSchema.parse("usr_0192f4a1-5555-4000-8000-000000000005"),
    image: null,
  },
};

const session = (expiresAt: string): PersonalRemoteSession => ({
  absoluteExpiresAt: "2026-09-21T00:00:00.000Z",
  deploymentId,
  expiresAt,
  token,
});

const store = () => {
  const secureStore = new MemorySecureStore();
  return {
    secureStore,
    sessions: createPersonalSessionStore(
      createSecureRecordStore({ keyPrefix: "opensteer.auth", secureStore }),
    ),
  };
};

describe("createPersonalSessionStore", () => {
  it("presents a live session under the PersonalRemote scheme, never Bearer", async () => {
    const { sessions } = store();
    await sessions.save(session("2026-09-15T00:00:00.000Z"));

    expect(await sessions.authorization(deploymentId, new Date("2026-09-14T00:00:00Z"))).toBe(
      `PersonalRemote ${token}`,
    );
  });

  it("presents nothing once the session can no longer be valid", async () => {
    const { sessions } = store();
    await sessions.save(session("2026-09-14T00:00:00.000Z"));

    expect(await sessions.authorization(deploymentId, new Date("2026-09-21T00:00:01Z"))).toBeNull();
  });

  it("keeps presenting a session past its sign-in idle deadline, which the Host renews on use", async () => {
    const { sessions } = store();
    await sessions.save(session("2026-09-14T00:00:00.000Z"));

    expect(await sessions.authorization(deploymentId, new Date("2026-09-20T00:00:00Z"))).toBe(
      `PersonalRemote ${token}`,
    );
  });

  it("retains the storage error if a new credential cannot be saved", async () => {
    const { sessions, secureStore } = store();
    const failure = new Error("Keychain refused the write.");
    secureStore.interrupt = () => {
      throw failure;
    };
    await expect(sessions.save(session("2026-09-15T00:00:00.000Z"))).rejects.toMatchObject({
      cause: failure,
      failure: { reason: "login-storage-unavailable" },
    });
    expect(await sessions.authorization(deploymentId, new Date("2026-09-14T00:00:00Z"))).toBeNull();
  });

  it("keeps the credential out of the deployment catalog's namespace", async () => {
    const { secureStore, sessions } = store();
    await sessions.save(session("2026-09-15T00:00:00.000Z"));

    expect(secureStore.keys).toEqual([
      `opensteer.auth.personal.${deploymentId}`,
      `opensteer.auth.personal.${deploymentId}.g0.0`,
    ]);
  });

  it("treats a record from another release as a session to establish again", async () => {
    const { secureStore, sessions } = store();
    const records = createSecureRecordStore({ keyPrefix: "opensteer.auth", secureStore });
    await records.write(`personal.${deploymentId}`, '{"token":"short"}');

    expect(await sessions.load(deploymentId)).toBeNull();
  });
});

describe("personalSessionFrom", () => {
  it("refuses a cookie the phone has nowhere to keep", () => {
    const response: SessionExchangeResponse = {
      credentialDelivery: "cookie",
      schemaVersion: 2,
      session: authenticatedSession,
    };

    expect(() => personalSessionFrom(deploymentId, response)).toThrow(/cannot hold/u);
  });
});

describe("Personal saved-view login lifetime", () => {
  it("allocates new IDs for replacements and deletes the key before changing the session", async () => {
    const records = createSecureRecordStore({
      keyPrefix: "test",
      secureStore: new MemorySecureStore(),
    });
    const id = createId("deployment"),
      changes: string[] = [];
    const store = createPersonalSessionStore(records, {
      beforeChange: async () => {
        changes.push((await records.read(`personal.${id}`)) ?? "absent");
      },
    });
    const session = {
      deploymentId: id,
      absoluteExpiresAt: "2027-01-01T00:00:00.000Z",
      expiresAt: "2027-01-01T00:00:00.000Z",
      token: "a".repeat(43) + "." + "b".repeat(43) + "=",
    };
    await store.save(session);
    const first = (await store.load(id))!.viewLoginId;
    expect(first).toEqual(expect.any(String));
    expect(changes).toEqual(["absent"]);
    await store.save(session);
    expect((await store.load(id))!.viewLoginId).not.toBe(first);
    expect(changes[1]).toContain(first);
    await store.clear(id);
    expect(await store.load(id)).toBeNull();
  });
  it("normalizes a legacy session once under concurrent loads and never resurrects a cleared record", async () => {
    const secureStore = new MemorySecureStore();
    const records = createSecureRecordStore({ keyPrefix: "test", secureStore });
    const id = createId("deployment");
    await records.write(
      `personal.${id}`,
      JSON.stringify({
        deploymentId: id,
        absoluteExpiresAt: "2027-01-01T00:00:00.000Z",
        expiresAt: "2027-01-01T00:00:00.000Z",
        token: "a".repeat(43) + "." + "b".repeat(43) + "=",
      }),
    );
    const store = createPersonalSessionStore(records);
    const sibling = createPersonalSessionStore(records);
    const [left, right] = await Promise.all([store.load(id), sibling.load(id)]);
    expect(left?.viewLoginId).toEqual(expect.any(String));
    expect(right).toEqual(left);
    expect(JSON.parse((await records.read(`personal.${id}`))!)).toEqual(left);
    expect(secureStore.keys).toEqual([`test.personal.${id}`, `test.personal.${id}.g1.0`]);
    await Promise.all([store.clear(id), store.load(id)]);
    expect(await store.load(id)).toBeNull();
  });
});

it("uses the record queue even with a parsed session memo, across rotation and clear", async () => {
  const backend = new MemorySecureStore();
  const open = () =>
    createPersonalSessionStore(
      createSecureRecordStore({
        keyPrefix: "opensteer.auth",
        secureStore: signInStorage(backend, "iPhone"),
      }),
    );
  const sessions = open();
  const sibling = open();
  const now = new Date("2026-09-14T00:00:00.000Z");
  const first = { ...session("2026-09-15T00:00:00.000Z"), viewLoginId: crypto.randomUUID() };
  const next = { ...first, viewLoginId: crypto.randomUUID(), token: token.replaceAll("A", "C") };
  await sessions.save(first);
  expect(await sibling.authorization(deploymentId, now, first.viewLoginId)).toBe(
    `PersonalRemote ${token}`,
  );
  await sibling.save(next);
  expect(await sessions.authorization(deploymentId, now, first.viewLoginId)).toBeNull();
  expect(await sessions.authorization(deploymentId, now, next.viewLoginId)).toBe(
    `PersonalRemote ${next.token}`,
  );
  await sessions.clear(deploymentId);
  expect(await sibling.authorization(deploymentId, now)).toBeNull();
  expect(await sibling.load(deploymentId)).toBeNull();
});

it("evicts parsed session caches across sibling stores immediately on clear", async () => {
  const backend = new MemorySecureStore();
  const records = createSecureRecordStore({
    keyPrefix: "opensteer.auth",
    secureStore: signInStorage(backend, "iPhone"),
  });
  const first = createPersonalSessionStore(records);
  const second = createPersonalSessionStore(records);
  const saved = { ...session("2026-09-15T00:00:00.000Z"), viewLoginId: crypto.randomUUID() };
  await first.save(saved);
  expect(await second.load(deploymentId)).toEqual(saved);
  await first.clear(deploymentId);
  // Even if the underlying backend were populated directly with the exact same bytes,
  // clear must have evicted the shared parsed memo rather than keeping it alive.
  expect(await second.load(deploymentId)).toBeNull();
});

it("does not repopulate the parsed memo with an old credential during concurrent rotation", async () => {
  const backend = new MemorySecureStore();
  const records = createSecureRecordStore({
    keyPrefix: "opensteer.auth",
    secureStore: signInStorage(backend, "iPhone"),
  });
  const store = createPersonalSessionStore(records);
  const now = new Date("2026-09-14T00:00:00.000Z");
  const first = { ...session("2026-09-15T00:00:00.000Z"), viewLoginId: crypto.randomUUID() };
  const next = { ...first, viewLoginId: crypto.randomUUID(), token: token.replaceAll("A", "D") };
  await store.save(first);
  const auth = store.authorization(deploymentId, now, first.viewLoginId);
  const rotate = store.save(next);
  await Promise.all([auth, rotate]);
  expect(await store.authorization(deploymentId, now, first.viewLoginId)).toBeNull();
  expect(await store.authorization(deploymentId, now, next.viewLoginId)).toBe(
    `PersonalRemote ${next.token}`,
  );
});
