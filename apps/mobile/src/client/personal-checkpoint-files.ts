import type { NativeOAuthManager } from "@opensteer/client/auth";
import {
  usesHostNativeOAuth,
  type DeploymentConnection,
  type ListingPrivateFilesystem,
} from "@opensteer/client/connections";
import {
  checkpointFence,
  checkpointKeyIsDetail,
  checkpointKeyViewer,
  noCheckpointFences,
  personalCheckpointMaxBytes,
  raiseCheckpointFence,
  type CheckpointFences,
  type CheckpointStorage,
} from "@opensteer/client/host";
import { DeploymentIdSchema, type DeploymentId } from "@opensteer/core";
import { z } from "zod";
import { createDeploymentCredentials } from "./deployment-credentials.js";
import type { PersonalSessionStore } from "./personal-session-store.js";

type Entry = { readonly savedAt: number; readonly bytes: number };
const fencesName = "fences.json";
const fencesMaxBytes = 64 * 1024;
const headerMaxBytes = 4_096;
const checkpointName = /^[0-9a-f]{16}\.json$/u;
// Bound the hint filename even if the cache spans many deployments.
const detailHint = /^details-([01]{1,128})-[0-9a-f]{16}$/u;
const journal = /\.(new|old)$/u;
const count = z.number().int().nonnegative();
const HeaderSchema = z.tuple([
  z.literal(1),
  z.string(),
  count,
  z.string().min(1),
  count,
  count.max(personalCheckpointMaxBytes),
]);
const FencesSchema = z.strictObject({
  all: count,
  deployments: z.record(z.string(), count),
  viewers: z.record(z.string(), count),
});

type CheckpointSession =
  | { readonly kind: "held"; readonly label: string }
  | { readonly kind: "none" }
  | { readonly kind: "unknown" };
export type CurrentCheckpointSession = (deploymentId: string) => Promise<CheckpointSession>;

const noSession = { kind: "none" } as const;
const unknownSession = { kind: "unknown" } as const;

/** The Documents root always exists, independent of checkpoint files and fences. */
export function checkpointDenials(
  files: ListingPrivateFilesystem,
  erase: (id: DeploymentId) => Promise<void>,
) {
  // A failed attempt stays here until another wipe or foreground retries it.
  const pending = new Map<string, Promise<void> | null>();
  const clear = async (id: DeploymentId) => {
    const path = `${files.root.replace(/\/$/u, "")}/${id}.deny`;
    // Exclusive creation is synchronous on both phones. Even an interrupted, empty
    // file denies. Start the cache's in-memory revocation in this same turn, even
    // if Documents refuses the marker.
    const marker = files.writeFileExclusive(path, "").catch(async (error: unknown) => {
      if (!(await files.fileExists(path))) throw error;
    });
    const [marked, erased] = await Promise.allSettled([marker, erase(id)]);
    if (marked.status === "rejected" || erased.status === "rejected") {
      pending.set(id, null);
      return;
    }
    await files.removeFile(path);
    pending.delete(id);
  };
  const invalidate = (id: DeploymentId) => {
    const running = pending.get(id);
    if (running) return running;
    const attempt = clear(id).catch(() => {
      pending.set(id, null);
    });
    pending.set(id, attempt);
    return attempt;
  };
  const scan = async () => {
    try {
      for (const name of await files.listFiles(files.root)) {
        if (!name.endsWith(".deny")) continue;
        const id = DeploymentIdSchema.safeParse(name.slice(0, -5));
        if (id.success) void invalidate(id.data);
      }
      return true;
    } catch {
      return false;
    }
  };
  // Only the directory listing gates saved state. Never wait for erasure here:
  // its own sweep asks for the same session labels.
  let ready = scan();
  return {
    invalidate,
    async retry() {
      if (!(await ready)) ready = scan();
      await ready;
      await Promise.all([...pending.keys()].map((id) => invalidate(DeploymentIdSchema.parse(id))));
    },
    guard:
      (current: CurrentCheckpointSession): CurrentCheckpointSession =>
      async (id) => {
        if (!(await ready)) return unknownSession;
        if (pending.has(id)) return noSession;
        const session = await current(id);
        return pending.has(id) ? noSession : session;
      },
  };
}

/** Only local credential state matters. A refreshable OAuth access token can expire offline. */
export function personalSessionLabel(
  client: {
    readonly catalog: {
      load(): Promise<{ readonly deployments: readonly DeploymentConnection[] }>;
    };
    readonly oauth: Pick<
      NativeOAuthManager,
      "authorizationHeader" | "hostCredentialState" | "hostViewLoginId" | "credentialStorageFailure"
    >;
    readonly sessions: PersonalSessionStore;
  },
  now: () => Date,
): CurrentCheckpointSession {
  const credentials = createDeploymentCredentials({
    now,
    oauth: client.oauth,
    sessions: client.sessions,
  });
  return async (deploymentId) => {
    try {
      const connection = (await client.catalog.load()).deployments.find(
        ({ authority }) => authority.document.deploymentId === deploymentId,
      );
      if (!connection) return noSession;
      // The OAuth manager reports a failed protected read as a status, not a rejection.
      const native = usesHostNativeOAuth(connection);
      if (native && client.oauth.credentialStorageFailure()) return unknownSession;
      if (!(await credentials.held(connection))) {
        // A pending OAuth flow obscures the previous login until it finishes or is cancelled.
        if (native && client.oauth.hostCredentialState(connection).status === "authorizing")
          return unknownSession;
        return noSession;
      }
      const login = await credentials.viewLoginId?.(connection);
      if (!login) return unknownSession;
      return { kind: "held", label: `${native ? "oauth" : "personal"}|${login}` };
    } catch {
      return unknownSession;
    }
  };
}

type ReadHeader = (
  path: string,
  maxHeaderBytes: number,
) => Promise<{ readonly prefix: Uint8Array; readonly size: number } | null>;

/** One process owns the directory. Each atomic file holds its own session and fence. */
export function fileCheckpointStorage(
  privateFiles: ListingPrivateFilesystem,
  directory: string,
  currentSession: CurrentCheckpointSession,
  options: { readonly readHeader?: ReadHeader } = {},
): CheckpointStorage {
  const nameOf = (key: string) => `${fileName(key)}.json`;
  let fences: CheckpointFences = noCheckpointFences;
  let entries = new Map<string, Entry>();
  let pendingScan = new Map<string, Promise<void> | undefined>();
  let pendingRemovals = new Map<string, Array<(key: string) => boolean>>();
  const sessionOf = async (deploymentId: string) => {
    try {
      return await currentSession(deploymentId);
    } catch {
      return unknownSession;
    }
  };
  const readHeader: ReadHeader =
    options.readHeader ??
    (async (path) => {
      const file = await privateFiles.readFile(path, personalCheckpointMaxBytes + headerMaxBytes);
      return file && { prefix: file.subarray(0, headerMaxBytes), size: file.byteLength };
    });

  const scanHeader = async (name: string, currentFences: CheckpointFences) => {
    const file = await readHeader(`${directory}/${name}`, headerMaxBytes);
    const held = file && parseHeader(file.prefix, file.size);
    return held &&
      name === nameOf(held.key) &&
      held.fence === checkpointFence(currentFences, held.viewer)
      ? held
      : null;
  };

  const sweep = async (currentFences: CheckpointFences, listed: readonly string[]) => {
    const names = new Set(listed.map((name) => name.replace(journal, "")));
    const sessions = new Map<string, Promise<CheckpointSession>>();
    const kept = new Map<string, Entry>();
    const pending = new Map<string, Promise<void> | undefined>();
    const preserveJournals = new Set<string>();
    const failures: unknown[] = [];
    const remove = async (name: string) => {
      await privateFiles.removeFile(`${directory}/${name}`).catch((error: unknown) => {
        failures.push(error);
      });
    };
    await Promise.all(
      [...names].map(async (name) => {
        if (name === fencesName) return;
        if (checkpointName.test(name)) {
          let held: ReturnType<typeof parseHeader>;
          try {
            held = await scanHeader(name, currentFences);
          } catch (error) {
            // An I/O refusal is no evidence about what the file contains.
            failures.push(error);
            preserveJournals.add(name);
            pending.set(name, undefined);
            return;
          }
          if (held) {
            const id = held.viewer.deploymentId;
            const lookup = sessions.get(id) ?? sessionOf(id);
            sessions.set(id, lookup);
            const session = await lookup;
            if (session.kind === "unknown") preserveJournals.add(name);
            if (
              session.kind === "unknown" ||
              (session.kind === "held" && session.label === held.session)
            ) {
              kept.set(held.key, { savedAt: held.savedAt, bytes: held.bytes });
              return;
            }
          }
        }
        await remove(name);
      }),
    );
    for (const name of listed) {
      if (journal.test(name) && !preserveJournals.has(name.replace(journal, "")))
        await remove(name);
    }
    return { kept, pending, failures, uncertain: preserveJournals.size > 0 };
  };

  const retryScan = (name: string): Promise<void> | undefined => {
    const scan = pendingScan;
    if (!scan.has(name)) return;
    const running = scan.get(name);
    if (running) return running;
    const attempt = (async () => {
      const held = await scanHeader(name, fences);
      const session = held && (await sessionOf(held.viewer.deploymentId));
      // A write, removal, or clear may have replaced this index entry during the read.
      if (scan !== pendingScan || !scan.has(name)) return;
      const filters = pendingRemovals.get(name);
      if (held && filters?.some((matches) => matches(held.key))) {
        await privateFiles.removeFile(`${directory}/${name}`);
        if (scan === pendingScan) {
          scan.delete(name);
          pendingRemovals.delete(name);
        }
        return;
      }
      scan.delete(name);
      pendingRemovals.delete(name);
      if (
        held &&
        (session?.kind === "unknown" ||
          (session?.kind === "held" && session.label === held.session)) &&
        held.fence === checkpointFence(fences, held.viewer)
      )
        entries.set(held.key, { savedAt: held.savedAt, bytes: held.bytes });
    })().catch(() => {
      if (scan.has(name)) scan.set(name, undefined);
    });
    scan.set(name, attempt);
    return attempt;
  };

  let ready: Promise<void> | undefined;
  const deferred = new Set<string>();
  let complete: Promise<void> | undefined;
  // Do not publish a starting fence until disk has answered. An I/O error
  // keeps the storage unavailable until a later use can read the fences.
  const startIndex = () =>
    (ready ??= (async () => {
      const data = await privateFiles.readFile(`${directory}/${fencesName}`, fencesMaxBytes);
      const loaded =
        data === null
          ? noCheckpointFences
          : FencesSchema.parse(JSON.parse(new TextDecoder().decode(data)));
      const listed = await privateFiles.listFiles(directory);
      // The empty hint file marks detail positions in the sorted list. Its checksum
      // covers both the marks and all names. Changed membership or any journal
      // requires a full pass. Older apps simply discard this unrecognized file.
      const names = listed.filter((name) => checkpointName.test(name)).sort();
      const hintName = (bits: string) => `details-${bits}-${fileName(bits + names.join(""))}`;
      const hints = listed.filter((name) => detailHint.test(name));
      const hint = hints.length === 1 ? hints[0] : undefined;
      const bits = hint && detailHint.exec(hint)?.[1];
      const valid =
        bits !== undefined &&
        bits.length === names.length &&
        hint === hintName(bits) &&
        !listed.some((name) => journal.test(name));
      if (valid) {
        names.forEach((name, i) => {
          if (bits[i] === "1") deferred.add(name);
        });
      }
      const first = valid ? listed.filter((name) => name !== hint && !deferred.has(name)) : listed;
      const { kept, pending, uncertain } = await sweep(loaded, first);
      // Learn only from a complete scan. No maintenance on writes or evictions.
      if (!valid && !uncertain && kept.size === names.length && names.length <= 128) {
        const details = new Set([...kept.keys()].filter(checkpointKeyIsDetail).map(nameOf));
        if (details.size) {
          const marks = names.map((name) => (details.has(name) ? "1" : "0")).join("");
          await privateFiles
            .writeFileExclusive(`${directory}/${hintName(marks)}`, "")
            .catch(() => false);
        }
      }
      fences = loaded;
      entries = kept;
      pendingScan = pending;
      pendingRemovals = new Map();
    })().catch((error: unknown) => {
      deferred.clear();
      ready = undefined;
      throw error;
    }));
  // All mutations wait for both passes. A shell read can finish during the second
  // pass, which only adds disjoint entries and never replaces a shell's lease.
  const ensureIndex = async (keyName?: string) => {
    await startIndex();
    if (!deferred.size || (keyName !== undefined && !deferred.has(keyName))) return;
    await (complete ??= sweep(fences, [...deferred]).then(({ kept, pending }) => {
      for (const [key, entry] of kept) entries.set(key, entry);
      for (const name of pending.keys()) pendingScan.set(name, undefined);
    }));
  };
  const available = (shellOnly = false) =>
    (shellOnly ? startIndex() : ensureIndex()).then(
      () => true,
      () => false,
    );

  return {
    list: async (hint) => {
      const scan = pendingScan;
      if (!(await available(hint === "shell"))) return [];
      // Retry files pending for this pass. Shell refresh skips deferred details.
      if (scan === pendingScan && scan.size > 0) {
        const retry = [...scan.keys()].filter((name) => !hint || !deferred.has(name));
        if (retry.length) await Promise.all(retry.map(retryScan));
      }
      return [...entries].map(([key, entry]) => ({ key, ...entry }));
    },
    // Null says there is nothing. What could not be read now rejects.
    read: async (key) => {
      const scan = pendingScan;
      const name = nameOf(key);
      await ensureIndex(name);
      if (scan === pendingScan && scan.has(name)) await retryScan(name);
      if (pendingScan.has(name)) throw new Error("This saved state could not be read.");
      const entry = entries.get(key);
      if (!entry) return null;
      const file = await privateFiles.readFile(
        `${directory}/${name}`,
        personalCheckpointMaxBytes + headerMaxBytes,
      );
      const held = file && parseHeader(file.subarray(0, headerMaxBytes), file.byteLength);
      if (!file || held?.key !== key) return null;
      const session = await sessionOf(held.viewer.deploymentId);
      if (session.kind === "unknown") throw new Error("This login could not be read.");
      if (
        session.kind !== "held" ||
        session.label !== held.session ||
        held.fence !== checkpointFence(fences, held.viewer) ||
        entries.get(key) !== entry
      )
        return null;
      return new TextDecoder().decode(file.subarray(held.offset));
    },
    fences: async () => {
      await startIndex();
      return fences;
    },
    write: async (key, value, guard, prepared) => {
      if (!(await available())) return false;
      const viewer = checkpointKeyViewer(key);
      if (
        !viewer ||
        viewer.deploymentId !== guard.deploymentId ||
        viewer.viewerId !== guard.viewerId ||
        checkpointFence(fences, viewer) !== guard.fence
      )
        return false;
      const session = await sessionOf(viewer.deploymentId);
      if (
        session.kind !== "held" ||
        checkpointFence(fences, viewer) !== guard.fence ||
        guard.isCurrent?.() === false
      )
        return false;
      const encoder = new TextEncoder();
      const body = prepared ?? encoder.encode(value);
      if (body.byteLength > personalCheckpointMaxBytes) return false;
      const savedAt = Date.now();
      const header = encoder.encode(
        JSON.stringify([1, key, savedAt, session.label, guard.fence, body.byteLength]) + "\n",
      );
      if (header.byteLength > headerMaxBytes) return false;
      const file = new Uint8Array(header.byteLength + body.byteLength);
      file.set(header);
      file.set(body, header.byteLength);
      const name = nameOf(key);
      await privateFiles.writeFileAtomic(`${directory}/${name}`, file);
      pendingScan.delete(name);
      pendingRemovals.delete(name);
      entries.set(key, { savedAt, bytes: body.byteLength });
      return true;
    },
    remove: async (keys) => {
      await ensureIndex();
      for (const key of keys) {
        const name = nameOf(key);
        await privateFiles.removeFile(`${directory}/${name}`);
        entries.delete(key);
        pendingScan.delete(name);
        pendingRemovals.delete(name);
      }
    },
    removeMatching: async (matches) => {
      await ensureIndex();
      // Register against all currently-pending files synchronously before any await so a
      // concurrent retryScan cannot publish a matching entry while earlier deletes are in flight.
      const scan = pendingScan;
      for (const name of scan.keys()) {
        const filters = pendingRemovals.get(name) ?? [];
        filters.push(matches);
        pendingRemovals.set(name, filters);
      }
      // Retry pending headers now so readable non-matching files survive while matching ones
      // are deleted; any file that remains unreadable cannot be proved safe to keep across
      // restarts or unrelated clears, so remove the disposable cache file on disk (failing
      // removal if storage itself refuses deletion).
      if (scan === pendingScan && scan.size > 0) {
        await Promise.all([...scan.keys()].map(retryScan));
      }
      for (const key of [...entries.keys()].filter(matches)) {
        const name = nameOf(key);
        await privateFiles.removeFile(`${directory}/${name}`);
        entries.delete(key);
        pendingScan.delete(name);
        pendingRemovals.delete(name);
      }
      if (scan === pendingScan && scan.size > 0) {
        for (const name of scan.keys()) {
          await privateFiles.removeFile(`${directory}/${name}`);
          scan.delete(name);
          pendingRemovals.delete(name);
        }
      }
    },
    clear: async (matches, scope) => {
      await ensureIndex();
      const failures: unknown[] = [];
      const attempt = async (step: () => Promise<unknown>) => {
        try {
          await step();
        } catch (error) {
          failures.push(error);
        }
      };
      fences = raiseCheckpointFence(fences, scope);
      await attempt(() =>
        privateFiles.writeFileAtomic(`${directory}/${fencesName}`, JSON.stringify(fences)),
      );
      for (const key of [...entries.keys()].filter(matches)) {
        entries.delete(key);
        await attempt(() => privateFiles.removeFile(`${directory}/${nameOf(key)}`));
      }
      await attempt(async () => {
        const swept = await sweep(fences, await privateFiles.listFiles(directory));
        entries = swept.kept;
        pendingScan = swept.pending;
        pendingRemovals = new Map();
        failures.push(...swept.failures);
      });
      if (failures.length)
        throw new AggregateError(failures, "Saved private state could not all be cleared.");
    },
  };
}

function parseHeader(prefix: Uint8Array, size: number) {
  const end = prefix.indexOf(10);
  if (end < 0) return null;
  try {
    const parsed = HeaderSchema.safeParse(
      JSON.parse(new TextDecoder().decode(prefix.subarray(0, end))),
    );
    if (!parsed.success) return null;
    const [, key, savedAt, session, fence, bytes] = parsed.data;
    const offset = end + 1;
    const viewer = checkpointKeyViewer(key);
    if (!viewer || offset + bytes !== size) return null;
    return { key, viewer, savedAt, session, fence, bytes, offset };
  } catch {
    return null;
  }
}

/** Drop every legacy Documents checkpoint (including this format) and older private formats. */
export async function dropObsoleteCheckpoints(
  documents: ListingPrivateFilesystem,
  storeName: string,
  format: number,
  checkpoints: ListingPrivateFilesystem | null,
): Promise<void> {
  const drop = async (files: ListingPrivateFilesystem, version: number) => {
    const directory = `${files.root.replace(/\/$/u, "")}/${storeName}/personal-stream-v${version}`;
    for (const name of await files.listFiles(directory).catch(() => []))
      await files.removeFile(`${directory}/${name}`).catch(() => false);
  };
  // Format 73 was the last in Documents and the first under the excluded root.
  for (let version = 64; version <= 73; version++) await drop(documents, version);
  if (checkpoints) {
    for (let version = 73; version < format; version++) await drop(checkpoints, version);
  }
}

/** A short, stable file name for a key (two 32-bit FNV-1a hashes). */
function fileName(key: string) {
  let a = 0x811c9dc5;
  let b = 0x01000193;
  for (let i = 0; i < key.length; i++) {
    const code = key.charCodeAt(i);
    a = Math.imul(a ^ code, 0x01000193);
    b = Math.imul(b ^ code, 0x811c9dc5);
  }
  return `${(a >>> 0).toString(16).padStart(8, "0")}${(b >>> 0).toString(16).padStart(8, "0")}`;
}
