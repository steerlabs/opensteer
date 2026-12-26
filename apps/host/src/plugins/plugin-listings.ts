import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { OpensteerError, type UserId } from "@opensteer/core";
import { liveAgentConnection, PluginAgentStore, type DatabaseSchema } from "@opensteer/database";
import {
  replacePrivateFileAtomically,
  securePrivateDirectory,
} from "@opensteer/shared/atomicPrivateFile";
import { systemClock, type Clock } from "@opensteer/shared/clock";
import type { Kysely } from "kysely";
import { z } from "zod";
import { DeadlineDrain } from "@opensteer/shared/deadlineDrain";
import { pluginListingSources } from "./engine-storage.js";
import { pluginOwnerId } from "./engine-protocol.js";
import { grantHolds, pluginAccountLimits } from "./plugin-authority.js";
import { mayList } from "./plugin-decision.js";
import type { PluginService } from "./plugin-service.js";
import { versionOf } from "./provider-names.js";

/** Until a listing is looked at again. The engine keeps one for seven days. */
const renewMs = 24 * 60 * 60_000;
const firstRetryMs = 60_000;
const pluginsAtOnce = 3;

const KeptSchema = z.array(z.tuple([z.string(), z.number()]));

/** One plugin's tools as they are with these of its accounts. */
export interface WantedListing {
  readonly key: string;
  readonly plugin: string;
  readonly accounts: readonly string[];
}

/**
 * What every live connected agent may find: for each plugin it was given, the accounts its tools are
 * listed for now, by its grant and the person's rules. The person's own tasks list the rest
 * themselves, and need it only where an account asks first. Those with the same accounts share one.
 * The key is another one when anything the listing depends on is: the version, a link or a new
 * sign-in.
 */
export async function wantedListings(
  database: Kysely<DatabaseSchema>,
  owner: UserId,
  releaseVersion: string,
  now = new Date(),
): Promise<WantedListing[]> {
  const agents = await database
    .selectFrom("agentConnections")
    .select(["id", "grant", "parentConnectionId"])
    .where("userId", "=", owner)
    .where("revokedAt", "is", null)
    .where("expiresAt", ">", now)
    .execute();
  const [settings, plugins, grants] = await Promise.all([
    new PluginAgentStore(database).settings(owner),
    pluginListingSources(database),
    // One made under another agent has what both have. Others may not have finished signing in yet,
    // and nothing wakes this once they do.
    Promise.all(
      agents.map(({ id, grant, parentConnectionId }) =>
        parentConnectionId === null
          ? [grant]
          : liveAgentConnection(database, owner, id, { acting: false }).then(
              (live) => [live.grant],
              (error: unknown) => {
                if (error instanceof OpensteerError) return [];
                throw error;
              },
            ),
      ),
    ),
  ]);
  const wanted = new Map<string, WantedListing>();
  for (const grant of [undefined, ...grants.flat()]) {
    const limits = pluginAccountLimits(settings, grant);
    const { accountAccess, listedAccounts } = limits;
    for (const { id, deployment, links } of plugins) {
      if (grant ? !grantHolds(grant, id, false) : !listedAccounts?.[id]) continue;
      const listed = listedAccounts?.[id] ?? accountAccess?.[id];
      const usable =
        listed && new Set(listed.flatMap((row) => (row.tools?.length === 0 ? [] : row.accountId)));
      const used = links.filter(
        ({ scope, account }) => scope === "app" || (usable?.has(account) ?? true),
      );
      const key = `${id}:${versionOf([releaseVersion, deployment, used])}`;
      const accounts = [
        ...new Set(used.flatMap(({ scope, account }) => (scope === "user" ? [account] : []))),
      ];
      const app = used.some(({ scope }) => scope === "app");
      if (mayList(limits, id, { user: accounts, app }))
        wanted.set(key, { key, plugin: id, accounts });
    }
  }
  return [...wanted.values()];
}

export interface PluginListingsOptions {
  readonly service: Pick<PluginService, "prepareTools">;
  readonly wanted: () => Promise<readonly WantedListing[]>;
  /** What was prepared when, so that a Home that starts asks nothing of the engine for it. */
  readonly file: string;
  readonly clock?: Clock;
  readonly onError: (error: unknown) => void;
}

/**
 * A connected agent that looks around never makes a plugin run with the person's accounts, and nobody
 * who looks makes one run with an account that asks first: they read listings that are already there.
 * The Home prepares them here on its own account, soon after anything that changes who may use which
 * accounts, and again each day.
 */
export class PluginListings {
  readonly #options: PluginListingsOptions;
  readonly #clock: Clock;
  readonly #drain: DeadlineDrain;
  readonly #closing = new AbortController();
  /** When each listing was last there, by its key. */
  #kept: Promise<Map<string, number>> | undefined;
  /** A listing that could not be prepared is tried again later each time. */
  readonly #failed = new Map<string, { readonly waitMs: number; readonly at: number }>();
  #saved = "";
  #started = false;

  constructor(options: PluginListingsOptions) {
    this.#options = options;
    this.#clock = options.clock ?? systemClock;
    this.#drain = new DeadlineDrain({
      clock: this.#clock,
      drain: () => this.#pass(),
      onError: options.onError,
    });
  }

  start(): void {
    this.#started = true;
    this.#drain.start();
  }

  /** A grant, a rule, a link, a sign-in or a version may have changed. */
  wake(): void {
    if (this.#started) this.#drain.wake();
  }

  /** The plugin dropped what it had cached, and the engine every listing made from it. */
  async dropped(plugin: string, at: number): Promise<void> {
    const kept = await this.#load();
    const gone = [...kept].filter(([key, there]) => key.startsWith(`${plugin}:`) && there <= at);
    for (const [key] of gone) kept.delete(key);
    if (gone.length) this.wake();
  }

  async idle(): Promise<void> {
    await this.#drain.settled();
  }

  /** A plugin may take its whole time to list: a Home that stops waits for none of them. */
  close(): Promise<void> {
    this.#closing.abort();
    return this.#drain.close();
  }

  async #pass(): Promise<Date | null> {
    const kept = await this.#load();
    const wanted = await this.#options.wanted();
    const keys = new Set(wanted.map(({ key }) => key));
    for (const known of [kept, this.#failed])
      for (const key of known.keys()) if (!keys.has(key)) known.delete(key);
    const due = ({ key }: WantedListing) => {
      const there = kept.get(key);
      return this.#failed.get(key)?.at ?? (there === undefined ? 0 : there + renewMs);
    };
    const now = this.#clock.now();
    const plugins = [
      ...Map.groupBy(
        wanted.filter((listing) => due(listing) <= now),
        ({ plugin }) => plugin,
      ),
    ];
    const worker = async () => {
      for (let next = plugins.shift(); next; next = plugins.shift())
        await this.#prepare(next[0], next[1], kept);
    };
    await Promise.all(Array.from({ length: pluginsAtOnce }, worker));
    await this.#save(kept);
    return wanted.length ? new Date(Math.min(...wanted.map(due))) : null;
  }

  async #prepare(plugin: string, listings: readonly WantedListing[], kept: Map<string, number>) {
    const { signal } = this.#closing;
    // The engine gives a plugin five seconds. One that needs longer goes on there meanwhile.
    const there = await this.#options.service
      .prepareTools(
        { plugin, accounts: listings.map(({ accounts }) => [...accounts]) },
        { caller: pluginOwnerId, mode: "automatic" },
        signal,
      )
      .catch(() => []);
    if (signal.aborted) return;
    const now = this.#clock.now();
    for (const [index, { key }] of listings.entries())
      if (there[index]) {
        kept.set(key, now);
        this.#failed.delete(key);
      } else {
        const waited = this.#failed.get(key)?.waitMs;
        const waitMs = Math.min(waited === undefined ? firstRetryMs : waited * 2, renewMs);
        this.#failed.set(key, { waitMs, at: now + waitMs });
      }
  }

  #load() {
    return (this.#kept ??= readFile(this.#options.file, "utf8")
      .then((text) => {
        const kept = new Map(KeptSchema.parse(JSON.parse(text)));
        this.#saved = text;
        return kept;
      })
      .catch(() => new Map<string, number>()));
  }

  async #save(kept: ReadonlyMap<string, number>) {
    const text = JSON.stringify([...kept]);
    if (text === this.#saved) return;
    await securePrivateDirectory(dirname(this.#options.file));
    await replacePrivateFileAtomically(this.#options.file, text);
    this.#saved = text;
  }
}
