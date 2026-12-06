import {
  DeploymentIdSchema,
  IsoDateTimeSchema,
  PersonalRemoteSessionCredentialSchema,
  personalRemoteAuthorizationScheme,
  type DeploymentId,
} from "@opensteer/core";
import { credentialStorageError } from "@opensteer/client/auth";
import type { SessionExchangeResponse } from "@opensteer/protocol";
import { z } from "zod";
import { MutationQueue } from "@opensteer/shared/mutationQueue";
import type { SecureRecordStore } from "../platform/secure-record-store.js";

/**
 * Where a phone keeps a Personal deployment's remote session.
 *
 * A browser and an Electron partition own a cookie jar the Host writes into; a
 * native client owns none, so the Host hands the credential back in the
 * exchange body and it becomes this application's to keep. That makes it a
 * secret of exactly the same weight as an OAuth refresh token, so it lives in
 * the same protected store, in its own namespace — never in the deployment
 * catalog, which is a rebuildable routing cache written in the clear.
 */
export const PersonalRemoteSessionSchema = z.strictObject({
  viewLoginId: z.uuid().optional(),
  absoluteExpiresAt: IsoDateTimeSchema,
  deploymentId: DeploymentIdSchema,
  expiresAt: IsoDateTimeSchema,
  token: PersonalRemoteSessionCredentialSchema,
});
export type PersonalRemoteSession = z.infer<typeof PersonalRemoteSessionSchema>;

export interface PersonalSessionStore {
  /**
   * The `Authorization` value this deployment presents, or null when there is
   * no session or the one held has expired. Deliberately not `Bearer`: that
   * scheme belongs to a Host's own OAuth server, and the two credential
   * families must never be readable by one parser.
   */
  authorization(
    deploymentId: DeploymentId,
    now: Date,
    expectedLoginId?: string,
  ): Promise<string | null>;
  clear(deploymentId: DeploymentId): Promise<void>;
  load(deploymentId: DeploymentId): Promise<PersonalRemoteSession | null>;
  save(session: PersonalRemoteSession): Promise<void>;
}

const mutationsByStore = new WeakMap<SecureRecordStore, Map<DeploymentId, MutationQueue>>();
const parsedByStore = new WeakMap<
  SecureRecordStore,
  {
    readonly entries: Map<DeploymentId, { raw: string; session: PersonalRemoteSession | null }>;
    readonly generations: Map<DeploymentId, number>;
  }
>();

export function createPersonalSessionStore(
  records: SecureRecordStore,
  options: {
    readonly beforeChange?: (deploymentId: DeploymentId) => Promise<void>;
    readonly willChange?: (deploymentId: DeploymentId, nextLoginId?: string) => void;
    readonly changed?: (session: PersonalRemoteSession) => void;
  } = {},
): PersonalSessionStore {
  const queues = mutationsByStore.get(records) ?? new Map<DeploymentId, MutationQueue>();
  mutationsByStore.set(records, queues);
  const mutations = (id: DeploymentId) => {
    const queue = queues.get(id) ?? new MutationQueue();
    queues.set(id, queue);
    return queue;
  };
  const parsedState = parsedByStore.get(records) ?? {
    entries: new Map<DeploymentId, { raw: string; session: PersonalRemoteSession | null }>(),
    generations: new Map<DeploymentId, number>(),
  };
  parsedByStore.set(records, parsedState);
  const parsedByRecord = parsedState.entries;
  const generationOf = (deploymentId: DeploymentId): number =>
    parsedState.generations.get(deploymentId) ?? 0;
  const evictParsed = (deploymentId: DeploymentId): void => {
    parsedState.generations.set(deploymentId, generationOf(deploymentId) + 1);
    parsedByRecord.delete(deploymentId);
  };
  const recordName = (deploymentId: DeploymentId): string => `personal.${deploymentId}`;

  const read = async (deploymentId: DeploymentId): Promise<PersonalRemoteSession | null> => {
    const generation = generationOf(deploymentId);
    const stored = await records.read(recordName(deploymentId)).catch((error: unknown) => {
      throw credentialStorageError(error);
    });
    if (stored === null) {
      if (generationOf(deploymentId) === generation) parsedByRecord.delete(deploymentId);
      return null;
    }
    const memo = parsedByRecord.get(deploymentId);
    if (memo?.raw === stored) return memo.session;
    let decoded: unknown;
    try {
      decoded = JSON.parse(stored);
    } catch {
      decoded = null;
    }
    const parsed = PersonalRemoteSessionSchema.safeParse(decoded);
    const session =
      parsed.success && parsed.data.deploymentId === deploymentId
        ? Object.freeze(parsed.data)
        : null;
    if (generationOf(deploymentId) === generation) {
      parsedByRecord.set(deploymentId, { raw: stored, session });
    }
    return session;
  };

  return {
    async authorization(deploymentId, now, expectedLoginId): Promise<string | null> {
      const session = await read(deploymentId);
      if (session === null) return null;
      if (expectedLoginId !== undefined && session.viewLoginId !== expectedLoginId) return null;
      // `expiresAt` is the idle deadline at sign-in, and the Host moves it
      // forward on use without telling this store. The Host enforces it; this
      // store keeps the credential until the session can no longer be valid.
      if (Date.parse(session.absoluteExpiresAt) <= now.getTime()) return null;
      return `${personalRemoteAuthorizationScheme} ${session.token}`;
    },

    clear: async (deploymentId) => {
      await options.beforeChange?.(deploymentId);
      await mutations(deploymentId).run(async () => {
        options.willChange?.(deploymentId);
        evictParsed(deploymentId);
        try {
          await records.remove(recordName(deploymentId));
        } finally {
          evictParsed(deploymentId);
        }
      });
    },

    load: (deploymentId) =>
      mutations(deploymentId).run(async () => {
        const current = await read(deploymentId);
        if (!current || current.viewLoginId) return current;
        const upgraded = { ...current, viewLoginId: globalThis.crypto.randomUUID() };
        evictParsed(deploymentId);
        try {
          await records.write(recordName(deploymentId), JSON.stringify(upgraded));
        } finally {
          evictParsed(deploymentId);
        }
        return upgraded;
      }),

    async save(session): Promise<void> {
      const parsed = PersonalRemoteSessionSchema.parse({
        ...session,
        viewLoginId: session.viewLoginId ?? globalThis.crypto.randomUUID(),
      });
      await options.beforeChange?.(parsed.deploymentId);
      await mutations(parsed.deploymentId).run(async () => {
        options.willChange?.(parsed.deploymentId, parsed.viewLoginId);
        evictParsed(parsed.deploymentId);
        try {
          await records
            .write(recordName(parsed.deploymentId), JSON.stringify(parsed))
            .catch((error: unknown) => {
              throw credentialStorageError(error);
            });
        } finally {
          evictParsed(parsed.deploymentId);
        }
      });
      options.changed?.(parsed);
    },
  };
}

/**
 * The session a header-delivered exchange established. Total over the response
 * union: a cookie-delivered answer to a phone's request is a Host that ignored
 * the delivery it was asked for, and there is nothing for this app to keep.
 */
export function personalSessionFrom(
  deploymentId: DeploymentId,
  response: SessionExchangeResponse,
): PersonalRemoteSession {
  if (response.credentialDelivery !== "header") {
    throw new Error("This Opensteer returned a session this app cannot hold.");
  }
  return PersonalRemoteSessionSchema.parse({
    viewLoginId: globalThis.crypto.randomUUID(),
    absoluteExpiresAt: response.credential.absoluteExpiresAt,
    deploymentId,
    expiresAt: response.credential.expiresAt,
    token: response.credential.token,
  });
}
