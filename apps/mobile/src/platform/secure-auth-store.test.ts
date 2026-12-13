import {
  LegacyHostCredentialSchema,
  type AccountCredential,
  type HostCredential,
} from "@opensteer/client/auth";
import { ControlPlaneAccountIdSchema } from "@opensteer/control-plane-protocol";
import { DeploymentIdSchema, HostInstanceIdSchema } from "@opensteer/core";
import { describe, expect, it, vi } from "vitest";
import { MemorySecureStore } from "./memory-secure-store.js";
import { createSecureAuthStore } from "./secure-auth-store.js";
import { createSecureRecordStore } from "./secure-record-store.js";
import { signInStorage } from "./sign-in-storage.js";

const updatedAt = "2026-09-14T00:00:00.000Z";

const accountCredential = (): AccountCredential => ({
  accessToken: "account-access-token-0123456789",
  accessTokenExpiresAt: updatedAt,
  email: "person@example.com",
  grantedScopes: ["openid", "profile"],
  issuerOrigin: "https://account.example.com",
  refreshToken: "account-refresh-token-0123456789",
  subject: ControlPlaneAccountIdSchema.parse("acct_0192f4a1-3333-4000-8000-000000000003"),
  updatedAt,
});

const hostCredential = (deploymentId: string): HostCredential => ({
  accessToken: `host-access-token-${deploymentId}`,
  accessTokenExpiresAt: updatedAt,
  canonicalOrigin: "https://host.example.com",
  deploymentId: DeploymentIdSchema.parse(deploymentId),
  grantedScopes: ["openid", "host:access"],
  hostInstanceId: HostInstanceIdSchema.parse("hst_0192f4a1-2222-4000-8000-000000000002"),
  hostKeyFingerprint: `sha256:${"A".repeat(43)}`,
  refreshToken: `host-refresh-token-${deploymentId}`,
  updatedAt,
});

const first = "dep_0192f4a1-1111-4000-8000-000000000001";
const second = "dep_0192f4a1-1111-4000-8000-000000000002";

const store = () => {
  const secureStore = new MemorySecureStore();
  const auth = createSecureAuthStore(
    createSecureRecordStore({ keyPrefix: "opensteer.auth", secureStore }),
  );
  return { auth, secureStore };
};

describe("createSecureAuthStore", () => {
  it("persists renewal randomness once and removes it on sign out", async () => {
    const { auth, secureStore } = store();
    const [first, second] = await Promise.all([
      auth.accountRenewalKey!(),
      auth.accountRenewalKey!(),
    ]);
    expect(first === second).toBe(true);
    const writes = vi.fn();
    secureStore.interrupt = writes;
    for (let i = 0; i < 100; i++) expect((await auth.accountRenewalKey!()) === first).toBe(true);
    expect(writes).not.toHaveBeenCalled();
    await auth.clearAccount();
    expect((await auth.accountRenewalKey!()) === first).toBe(false);
  });

  it("replaces a malformed renewal key without removing the saved Account", async () => {
    const { auth, secureStore } = store();
    const records = createSecureRecordStore({ keyPrefix: "opensteer.auth", secureStore });
    await auth.setAccount(accountCredential());
    await records.write("account.renewal", "damaged");
    const replacement = await auth.accountRenewalKey!();
    expect(replacement !== "damaged" && replacement === (await auth.accountRenewalKey!())).toBe(
      true,
    );
    expect((await auth.load()).account?.subject).toBe(accountCredential().subject);
  });

  it("retries protected storage before allowing the first renewal", async () => {
    const { auth, secureStore } = store();
    secureStore.interrupt = () => {
      throw new Error("write interrupted");
    };
    await expect(auth.accountRenewalKey!()).rejects.toThrow("write interrupted");
    secureStore.interrupt = () => undefined;
    const key = await auth.accountRenewalKey!();
    expect((await auth.accountRenewalKey!()) === key).toBe(true);
  });

  it("keeps the previous strict Host record format and ignores missing binding metadata", async () => {
    const records = createSecureRecordStore({
      keyPrefix: "opensteer.auth",
      secureStore: new MemorySecureStore(),
    });
    const auth = createSecureAuthStore(records);
    const host = {
      ...hostCredential(first),
      accountIdentity: null,
      viewLoginId: crypto.randomUUID(),
    };
    await auth.setAccount(accountCredential());
    await auth.setHost(host);
    expect(
      LegacyHostCredentialSchema.parse(JSON.parse((await records.read(`host.${first}`))!)),
    ).not.toHaveProperty("accountIdentity");
    expect((await auth.load()).hosts).toEqual([host]);
    await records.remove(`host.${first}.binding`);
    expect((await auth.load()).hosts[0]?.accountIdentity).toBeUndefined();
    expect((await auth.load()).account).not.toBeNull();
  });

  it("keeps one record per Host credential", async () => {
    const { auth, secureStore } = store();
    await auth.setHost(hostCredential(first));
    await auth.setHost(hostCredential(second));

    expect(secureStore.keys).toContain(`opensteer.auth.host.${first}`);
    expect(secureStore.keys).toContain(`opensteer.auth.host.${second}`);
    expect((await auth.load()).hosts.map(({ deploymentId }) => deploymentId)).toEqual([
      first,
      second,
    ]);
  });

  it("upgrades legacy Account and Host records once and keeps the Host binding separate", async () => {
    const secureStore = new MemorySecureStore();
    const records = createSecureRecordStore({ keyPrefix: "opensteer.auth", secureStore });
    const account = accountCredential();
    const host = hostCredential(first);
    const binding = { issuer: account.issuerOrigin, subject: account.subject };
    await records.write("account", JSON.stringify(account));
    await records.write("hosts", JSON.stringify([first]));
    await records.write(`host.${first}`, JSON.stringify(host));
    await records.write(
      `host.${first}.binding`,
      JSON.stringify({ refreshToken: host.refreshToken, accountIdentity: binding }),
    );
    const writes = vi.spyOn(records, "write");
    const upgraded = await createSecureAuthStore(records).load();
    expect(upgraded.account).toEqual({ ...account, viewLoginId: expect.any(String) });
    expect(upgraded.hosts).toEqual([
      { ...host, accountIdentity: binding, viewLoginId: expect.any(String) },
    ]);
    expect(JSON.parse((await records.read(`host.${first}`))!)).toEqual({
      ...host,
      viewLoginId: upgraded.hosts[0]!.viewLoginId,
    });
    expect(await createSecureAuthStore(records).load()).toEqual(upgraded);
    expect(writes.mock.calls.map(([name]) => name)).toEqual(["account", `host.${first}`]);
  });

  it("reports a failed ID write and keeps the usable Account credential", async () => {
    const secureStore = new MemorySecureStore();
    const records = createSecureRecordStore({ keyPrefix: "opensteer.auth", secureStore });
    const account = accountCredential();
    await records.write("account", JSON.stringify(account));
    const failure = new Error("The protected store is read-only.");
    secureStore.interrupt = () => {
      throw failure;
    };
    const report = vi.fn();
    const loaded = await createSecureAuthStore(records, report).load();
    expect(report).toHaveBeenCalledExactlyOnceWith(failure);
    expect(loaded.account).toEqual(account);
    expect(await records.read("account")).toBe(JSON.stringify(account));
  });

  it("replaces a Host credential rather than adding a second", async () => {
    const { auth } = store();
    await auth.setHost(hostCredential(first));
    const replacement = { ...hostCredential(first), accessToken: "host-access-token-replaced" };

    const state = await auth.setHost(replacement);

    expect(state.hosts).toEqual([replacement]);
  });

  it("removes only the named Deployment's record", async () => {
    const { auth, secureStore } = store();
    await auth.setHost(hostCredential(first));
    await auth.setHost(hostCredential(second));

    const state = await auth.clearHost(first);

    expect(state.hosts.map(({ deploymentId }) => deploymentId)).toEqual([second]);
    expect(secureStore.keys).not.toContain(`opensteer.auth.host.${first}`);
    expect(secureStore.keys).toContain(`opensteer.auth.host.${second}`);
  });

  it("clears several Deployments at once and refuses duplicates", async () => {
    const { auth } = store();
    await auth.setHost(hostCredential(first));
    await auth.setHost(hostCredential(second));

    expect((await auth.clearHosts([first, second])).hosts).toEqual([]);
    expect(() => auth.clearHosts([first, first])).toThrow(/duplicate/u);
  });

  it("signs out an identity this release cannot parse instead of failing", async () => {
    const { auth, secureStore } = store();
    const records = createSecureRecordStore({ keyPrefix: "opensteer.auth", secureStore });
    await records.write("account", JSON.stringify({ shape: "from another release" }));

    expect((await auth.load()).account).toBeNull();
  });

  it("never writes a credential into the index", async () => {
    const { auth, secureStore } = store();
    const credential = hostCredential(first);
    await auth.setHost(credential);

    expect(secureStore.peek("opensteer.auth.hosts.g0.0")).toBe(JSON.stringify([first]));
  });

  it("touches only the record that changed, never the credentials it keeps", async () => {
    const { auth, secureStore } = store();
    await auth.setHost(hostCredential(first));
    await auth.setHost(hostCredential(second));
    const written: string[] = [];
    secureStore.interrupt = (step) => {
      if (step.startsWith("set:")) written.push(step.slice(4));
    };

    await auth.setHost({ ...hostCredential(first), accessToken: "host-access-token-replaced" });

    // The index already lists both, and the second Deployment's credential did
    // not change: rewriting either would multiply Keychain work and the number
    // of ways one sign-in can damage another.
    expect(written.every((key) => key.startsWith(`opensteer.auth.host.${first}`))).toBe(true);
  });

  it("removes without rewriting the credentials it keeps", async () => {
    const { auth, secureStore } = store();
    await auth.setHost(hostCredential(first));
    await auth.setHost(hostCredential(second));
    const written: string[] = [];
    secureStore.interrupt = (step) => {
      if (step.startsWith("set:")) written.push(step.slice(4));
    };

    await auth.clearHost(first);

    expect(written.some((key) => key.startsWith(`opensteer.auth.host.${second}`))).toBe(false);
  });

  it("leaves the index naming only credentials that were stored when a record write fails", async () => {
    const { auth, secureStore } = store();
    await auth.setHost(hostCredential(first));
    secureStore.interrupt = (step) => {
      if (step === `set:opensteer.auth.host.${second}.g0.0`) {
        throw new Error("The operating system stopped this app.");
      }
    };

    await expect(auth.setHost(hostCredential(second))).rejects.toThrow(/stopped this app/u);

    secureStore.interrupt = () => undefined;
    expect((await auth.load()).hosts.map(({ deploymentId }) => deploymentId)).toEqual([first]);
    expect(secureStore.peek("opensteer.auth.hosts.g0.0")).toBe(JSON.stringify([first]));
  });
});

it("serializes sibling updates to the same index and reads independent records in parallel", async () => {
  const { auth, secureStore } = store();
  const records = createSecureRecordStore({ keyPrefix: "opensteer.auth", secureStore });
  const sibling = createSecureAuthStore(records);
  await Promise.all([auth.setHost(hostCredential(first)), sibling.setHost(hostCredential(second))]);
  const read = records.read.bind(records);
  const wait = Promise.withResolvers<string | null>();
  const reads = vi
    .spyOn(records, "read")
    .mockImplementation((name) => (name === "account" ? wait.promise : read(name)));
  const loading = auth.load();
  await vi.waitFor(() => {
    expect(reads).toHaveBeenCalledWith("signedOutTeams");
    expect(reads).toHaveBeenCalledWith(`host.${second}`);
    expect(reads).toHaveBeenCalledWith(`host.${second}.binding`);
  });
  wait.resolve(null);
  expect((await loading).hosts.map(({ deploymentId }) => deploymentId)).toEqual([first, second]);
});

it("shares sign-out across auth handles with separately decorated Keychain access", async () => {
  const backend = new MemorySecureStore();
  const open = () =>
    createSecureAuthStore(
      createSecureRecordStore({
        keyPrefix: "opensteer.auth",
        secureStore: signInStorage(backend, "iPhone"),
      }),
    );
  const auth = open();
  const sibling = open();
  await auth.setAccount(accountCredential());
  expect((await sibling.load()).account?.subject).toBe(accountCredential().subject);
  await auth.clearAccount();
  expect((await sibling.load()).account).toBeNull();
});
