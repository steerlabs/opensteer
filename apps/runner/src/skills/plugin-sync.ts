import { hostInternalRoutePaths, hostRoute, type HostPluginsSync } from "@opensteer/protocol";
import { HostTransportError, type HostTransport } from "@opensteer/runner-client";
import { readBoundedResponse } from "@opensteer/shared/boundedJson";
import type { RunnerLogger } from "../host/host-connection.js";
import { fetchPluginPackage, prunePluginCache, retainPluginPackages } from "./plugin-cache.js";

export interface PluginSyncPort {
  apply(sync: HostPluginsSync): void;
  ensure(digest: string): void;
  close(): Promise<void>;
}

const requestSyncIntervalMs = 5_000;

type PluginManifest = Pick<HostPluginsSync, "manifestId" | "token" | "tokenExpiresAt"> & {
  readonly digests: ReadonlySet<string>;
};

interface PluginSyncOptions {
  readonly hostTransport: HostTransport;
  readonly stateDirectory: string;
  readonly requestSync: () => void;
  readonly logger?: RunnerLogger;
}

export class PluginSyncManager implements PluginSyncPort {
  readonly #options: PluginSyncOptions;
  readonly #lifetime = new AbortController();
  readonly #queued = new Set<string>();
  readonly #downloading = new Set<string>();
  #incoming:
    | {
        readonly first: HostPluginsSync;
        readonly chunks: Map<number, HostPluginsSync["versions"]>;
      }
    | undefined;
  #desired: PluginManifest | undefined;
  #refreshedManifest: PluginManifest | undefined;
  readonly #refreshCovered = new Set<string>();
  #retainedDigests: string[] = [];
  #release: (() => Promise<void>) | undefined;
  #work: Promise<void> | undefined;
  #closing: Promise<void> | undefined;
  #nextSyncRequestAt = 0;
  #syncPending = false;

  constructor(options: PluginSyncOptions) {
    this.#options = options;
  }

  apply(sync: HostPluginsSync): void {
    if (this.#lifetime.signal.aborted) return;
    if (this.#desired?.manifestId === sync.manifestId && this.#desired.token === sync.token) return;
    let versions = sync.versions;
    if (sync.chunkCount > 1) {
      if (
        this.#incoming?.first.manifestId !== sync.manifestId ||
        this.#incoming.first.connectionId !== sync.connectionId
      ) {
        this.#incoming = { first: sync, chunks: new Map() };
      }
      const { first, chunks } = this.#incoming;
      if (
        first.chunkCount !== sync.chunkCount ||
        first.token !== sync.token ||
        first.tokenExpiresAt !== sync.tokenExpiresAt ||
        chunks.has(sync.chunkIndex)
      )
        return;
      chunks.set(sync.chunkIndex, sync.versions);
      if (chunks.size !== sync.chunkCount) return;
      versions = Array.from({ length: sync.chunkCount }, (_, index) => chunks.get(index)!).flat();
    }
    this.#incoming = undefined;
    const digests = new Set(versions.map(({ digest }) => digest));
    this.#desired = {
      manifestId: sync.manifestId,
      token: sync.token,
      tokenExpiresAt: sync.tokenExpiresAt,
      digests,
    };
    for (const digest of this.#refreshCovered)
      if (!digests.has(digest)) this.#refreshCovered.delete(digest);
    this.#syncPending = true;
    this.#queued.clear();
    for (const digest of digests) this.#queued.add(digest);
    this.#start();
  }

  ensure(digest: string): void {
    if (this.#lifetime.signal.aborted || this.#downloading.has(digest)) return;
    if (!this.#usableToken()) {
      this.#requestSync();
      return;
    }
    this.#queued.add(digest);
    this.#start();
  }

  close(): Promise<void> {
    this.#lifetime.abort();
    this.#queued.clear();
    this.#incoming = undefined;
    this.#desired = undefined;
    this.#refreshedManifest = undefined;
    this.#refreshCovered.clear();
    this.#closing ??= (async () => {
      try {
        await this.#work;
      } finally {
        await this.#release?.();
        this.#release = undefined;
      }
    })();
    return this.#closing;
  }

  #start(): void {
    this.#work ??= Promise.resolve()
      .then(() => this.#workLoop())
      .catch(() => this.#options.logger?.error("Plugin cache sync failed"))
      .finally(() => {
        this.#work = undefined;
        if (!this.#lifetime.signal.aborted && (this.#syncPending || this.#queued.size))
          this.#start();
      });
  }

  async #workLoop(): Promise<void> {
    const { stateDirectory } = this.#options;
    while (!this.#lifetime.signal.aborted && (this.#syncPending || this.#queued.size)) {
      const sync = this.#syncPending ? this.#desired : undefined;
      this.#syncPending = false;
      if (sync) {
        const digests = [...sync.digests].sort();
        if (JSON.stringify(digests) !== JSON.stringify(this.#retainedDigests)) {
          const release = await retainPluginPackages(stateDirectory, digests).catch(
            (error: unknown) => {
              if (this.#desired === sync) this.#queued.clear();
              throw error;
            },
          );
          const previous = this.#release;
          this.#release = release;
          this.#retainedDigests = digests;
          await previous?.();
        }
        if (this.#desired !== sync) continue;
        if (!this.#usableToken()) this.#requestSync();
      }
      const queue = this.#queued.values();
      const worker = async () => {
        while (!this.#lifetime.signal.aborted && !this.#syncPending) {
          const item = queue.next();
          if (item.done) return;
          const digest = item.value;
          this.#queued.delete(digest);
          await this.#download(digest);
        }
      };
      // Both workers share the iterator and remove each digest before yielding.
      await Promise.all([worker(), worker()]);
      if (sync && !this.#syncPending && !this.#lifetime.signal.aborted)
        await prunePluginCache(stateDirectory);
    }
  }

  async #download(digest: string): Promise<void> {
    this.#downloading.add(digest);
    let attempted: PluginManifest | undefined;
    try {
      await fetchPluginPackage({
        digest,
        stateDirectory: this.#options.stateDirectory,
        fetchSnapshot: async () => {
          this.#lifetime.signal.throwIfAborted();
          const token = this.#usableToken();
          if (!token) {
            this.#requestSync();
            throw new Error("Plugin sync token unavailable");
          }
          attempted = this.#desired;
          const signal = AbortSignal.any([this.#lifetime.signal, AbortSignal.timeout(30_000)]);
          const path = hostRoute(hostInternalRoutePaths.plugins, { digest });
          const response = await this.#options.hostTransport.fetch(path, {
            headers: { authorization: `Bearer ${token}` },
            signal,
          });
          return JSON.parse(
            Buffer.from(
              await readBoundedResponse(response, {
                maximumBytes: 96 * 1024 * 1024,
                signal,
                sizeError: () => new Error("Plugin package too large"),
              }),
            ).toString("utf8"),
          ) as unknown;
        },
      });
      this.#refreshCovered.delete(digest);
    } catch (error) {
      if (this.#lifetime.signal.aborted) return;
      if (error instanceof HostTransportError) {
        if (error.kind === "refused" && (error.status === 401 || error.status === 404))
          this.#refreshRefusedManifest(attempted, digest);
        this.#options.logger?.error("Plugin package sync failed", {
          digest,
          kind: error.kind,
          status: error.status,
          code: error.code,
        });
      } else {
        this.#options.logger?.error("Plugin package sync failed", { digest });
      }
    } finally {
      this.#downloading.delete(digest);
    }
  }

  #refreshRefusedManifest(manifest: PluginManifest | undefined, digest: string): void {
    if (
      !manifest ||
      manifest !== this.#desired ||
      manifest === this.#refreshedManifest ||
      !manifest.digests.has(digest) ||
      this.#refreshCovered.has(digest)
    )
      return;
    this.#refreshedManifest = manifest;
    // One refresh retries every desired digest. A still-missing digest on the
    // replacement token cannot request another refresh until it succeeds or is dropped.
    for (const desired of manifest.digests) this.#refreshCovered.add(desired);
    this.#requestSync(true);
  }

  #usableToken(): string | undefined {
    return this.#desired && Date.parse(this.#desired.tokenExpiresAt) > Date.now()
      ? this.#desired.token
      : undefined;
  }

  #requestSync(refusedManifest = false): void {
    if (this.#lifetime.signal.aborted || (!refusedManifest && Date.now() < this.#nextSyncRequestAt))
      return;
    this.#nextSyncRequestAt = Date.now() + requestSyncIntervalMs;
    try {
      this.#options.requestSync();
    } catch {
      this.#options.logger?.error("Plugin sync request failed");
    }
  }
}
