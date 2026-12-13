import { z } from "zod";
import { DeploymentIdSchema, type DeploymentId } from "@opensteer/core";
import {
  AccountCredentialSchema,
  LegacyHostCredentialSchema,
  HostCredentialSchema,
  emptyProtectedAuthState,
  type AccountCredential,
  type HostCredential,
  type ProtectedAuthState,
  type ProtectedAuthStore,
} from "@opensteer/client/auth";
import { MutationQueue } from "@opensteer/shared/mutationQueue";
import type { SecureRecordStore } from "./secure-record-store.js";

const accountRecord = "account";
// Separate from the credential so older builds can still load the Account.
const renewalRecord = "account.renewal";
const RenewalSchema = z.object({
  login: z.uuid().nullable(),
  updatedAt: z.string(),
  id: z.uuidv4(),
});
const hostIndexRecord = "hosts";
const hostRecord = (deploymentId: DeploymentId): string => `host.${deploymentId}`;

const HostBindingSchema = HostCredentialSchema.pick({ refreshToken: true, accountIdentity: true });
const hostBindingRecord = (id: DeploymentId): string => `${hostRecord(id)}.binding`;

const HostIndexSchema = DeploymentIdSchema.array().max(100);
const mutationsByStore = new WeakMap<SecureRecordStore, MutationQueue>();

/**
 * The client's credential store on a phone, one record per credential.
 *
 * The Keychain and the Keystore hold one secret per key, so that is how the
 * records are kept: signing out of one Deployment deletes one item, and no
 * operation ever rewrites every credential the device holds. The index beside
 * them lists Deployment ids only — it is what makes the set enumerable in a
 * store that cannot list itself, and it is never a second copy of a credential.
 *
 * Like the Desktop's, this is a rebuildable cache: a record this release cannot
 * parse is a signed-out identity, not a fault, and is removed on the next
 * mutation. A record the platform cannot return at all is a fault and is
 * reported, because that is the difference between "sign in again" and "this
 * device's protected storage is broken".
 */
export function createSecureAuthStore(
  records: SecureRecordStore,
  onLoginIdWriteFailure?: (error: unknown) => void,
): ProtectedAuthStore {
  const mutations = mutationsByStore.get(records) ?? new MutationQueue();
  mutationsByStore.set(records, mutations);

  // Only hydration upgrades old records. Refreshes carry the hydrated ID with
  // the rotated tokens in the regular credential write.
  const withLoginId = async <T extends { viewLoginId?: string | undefined }>(
    record: string,
    credential: T,
  ): Promise<T> => {
    if (credential.viewLoginId) return credential;
    const upgraded = { ...credential, viewLoginId: globalThis.crypto.randomUUID() };
    try {
      await records.write(record, JSON.stringify(upgraded));
      return upgraded;
    } catch (error) {
      onLoginIdWriteFailure?.(error);
      return credential;
    }
  };

  const readAccount = async (): Promise<AccountCredential | null> => {
    const stored = await records.read(accountRecord);
    if (stored === null) return null;
    const parsed = AccountCredentialSchema.safeParse(safeJson(stored));
    if (!parsed.success) return null;
    return parsed.data;
  };

  const readHostIndex = async (): Promise<readonly DeploymentId[]> => {
    const stored = await records.read(hostIndexRecord);
    if (stored === null) return [];
    const parsed = HostIndexSchema.safeParse(safeJson(stored));
    return parsed.success ? parsed.data : [];
  };

  const readHosts = async (): Promise<HostCredential[]> => {
    const hosts = await Promise.all(
      (await readHostIndex()).map(async (deploymentId) => {
        const [stored, binding] = await Promise.allSettled([
          records.read(hostRecord(deploymentId)),
          records.read(hostBindingRecord(deploymentId)),
        ]);
        if (stored.status === "rejected") throw stored.reason;
        if (stored.value === null) return null;
        const parsed = LegacyHostCredentialSchema.safeParse(safeJson(stored.value));
        if (!parsed.success || parsed.data.deploymentId !== deploymentId) return null;
        if (binding.status === "rejected") throw binding.reason;
        const metadata = HostBindingSchema.safeParse(safeJson(binding.value ?? "null")).data;
        return {
          ...parsed.data,
          ...(metadata?.refreshToken === parsed.data.refreshToken &&
          metadata?.accountIdentity !== undefined
            ? { accountIdentity: metadata.accountIdentity }
            : {}),
        };
      }),
    );
    return hosts.filter((host) => host !== null);
  };

  const load = async (upgrade = false): Promise<ProtectedAuthState> => {
    const [account, hosts, signedOut] = await Promise.all([
      readAccount(),
      readHosts(),
      records.read("signedOutTeams"),
    ]);
    const signedOutTeams = HostIndexSchema.parse(safeJson(signedOut ?? "[]"));
    if (!upgrade) return { ...emptyProtectedAuthState(), account, hosts, signedOutTeams };
    const [upgradedAccount, upgradedHosts] = await Promise.all([
      account && withLoginId(accountRecord, account),
      Promise.all(
        hosts.map(async ({ accountIdentity, ...host }) => ({
          ...(await withLoginId(hostRecord(host.deploymentId), host)),
          ...(accountIdentity === undefined ? {} : { accountIdentity }),
        })),
      ),
    ]);
    return {
      ...emptyProtectedAuthState(),
      account: upgradedAccount,
      hosts: upgradedHosts,
      signedOutTeams,
    };
  };

  /**
   * Drops Deployments from the index, then removes the records they named.
   *
   * The index is narrowed first, so an interruption leaves an unreferenced
   * record rather than an index entry with nothing behind it — and the
   * retained credentials are not touched at all, which is the whole point of
   * one record per credential.
   */
  const removeHosts = (ids: ReadonlySet<DeploymentId>): Promise<ProtectedAuthState> =>
    mutations.run(async () => {
      const previous = await readHostIndex();
      const dropped = previous.filter((deploymentId) => ids.has(deploymentId));
      if (dropped.length > 0) {
        await records.write(
          hostIndexRecord,
          JSON.stringify(previous.filter((deploymentId) => !ids.has(deploymentId))),
        );
        for (const deploymentId of dropped) {
          await records.remove(hostBindingRecord(deploymentId));
          await records.remove(hostRecord(deploymentId));
        }
      }
      return load();
    });

  return {
    assertAvailable: () => records.assertAvailable(),
    setHostSignOutSuppression: (deploymentId, suppressed) =>
      mutations.run(async () => {
        const current = await load();
        await records.write(
          "signedOutTeams",
          JSON.stringify([
            ...(current.signedOutTeams ?? []).filter((id) => id !== deploymentId),
            ...(suppressed ? [deploymentId] : []),
          ]),
        );
        return load();
      }),

    accountRenewalId: (credential) =>
      mutations.run(async () => {
        const login = credential.viewLoginId ?? null;
        const updatedAt = credential.updatedAt;
        const saved = await records.read(renewalRecord);
        if (saved !== null) {
          const attempt = RenewalSchema.safeParse(safeJson(saved)).data;
          if (attempt && attempt.login === login && attempt.updatedAt === updatedAt)
            return attempt.id;
        }
        const id = globalThis.crypto.randomUUID();
        await records.write(renewalRecord, JSON.stringify({ login, updatedAt, id }));
        return id;
      }),

    clearAccount: () =>
      mutations.run(async () => {
        await records.remove(accountRecord);
        await records.remove(renewalRecord);
        return { ...(await load()), account: null };
      }),

    clearHost: (deploymentId) => removeHosts(new Set([DeploymentIdSchema.parse(deploymentId)])),

    clearHosts: (deploymentIds) => {
      const ids = new Set(deploymentIds.map((value) => DeploymentIdSchema.parse(value)));
      if (ids.size !== deploymentIds.length) {
        throw new Error("Host credential removal contains duplicate Deployments.");
      }
      return removeHosts(ids);
    },

    load: () => mutations.run(() => load(true)),

    setAccount: (credential) => {
      const parsed = AccountCredentialSchema.parse(credential);
      return mutations.run(async () => {
        await records.write(accountRecord, JSON.stringify(parsed));
        return { ...(await load()), account: parsed };
      });
    },

    setHost: (credential) => {
      const parsed = HostCredentialSchema.parse(credential);
      return mutations.run(async () => {
        // The record first, the index second: a write that stops between them
        // leaves a record nothing points at, which the next mutation's index
        // write adopts or the next removal ignores. The other way round leaves
        // the index promising a credential that was never stored.
        await records.write(
          hostBindingRecord(parsed.deploymentId),
          JSON.stringify(
            HostBindingSchema.parse({
              refreshToken: parsed.refreshToken,
              ...(parsed.accountIdentity === undefined
                ? {}
                : { accountIdentity: parsed.accountIdentity }),
            }),
          ),
        );
        const { accountIdentity: _binding, ...legacy } = parsed;
        await records.write(
          hostRecord(parsed.deploymentId),
          JSON.stringify(LegacyHostCredentialSchema.parse(legacy)),
        );
        const index = await readHostIndex();
        if (!index.includes(parsed.deploymentId)) {
          await records.write(hostIndexRecord, JSON.stringify([...index, parsed.deploymentId]));
        }
        return load();
      });
    },
  };
}

function safeJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}
