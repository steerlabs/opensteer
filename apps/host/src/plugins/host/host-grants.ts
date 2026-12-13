/**
 * The invocations the Home issues to plugin code. Each names who the plugin acts for, which
 * plugin and build, which links it may use, and the one account seam it reaches them through.
 * A capability call is answered only for an invocation issued here and still live, after the
 * admission that issued it is checked again: what plugin code passes along grants nothing, and
 * nothing is kept per build, so a cached worker never carries one caller's authority to another.
 */
import { randomUUID } from "node:crypto";
import type { AccountDeclaration } from "@opensteer/plugin-framework/contract";
import type { Stamp } from "@opensteer/plugin-host/protocol";
import type { EngineAccountMetadata, PluginInput } from "../engine-protocol.js";
import type { PluginService } from "../plugin-service.js";
import type {
  HostCapabilityHandlers,
  HostInvocation,
  IssuedInvocation,
} from "./host-capabilities.js";
import { PluginAccounts } from "./host-accounts.js";

type Engine = Pick<PluginService, "accountCredential" | "accountList" | "accountRejected">;

/** What a plugin may do with its accounts during one invocation. */
export type HostAccountSeam = Pick<PluginAccounts, "token" | "list" | "owners" | "rejected">;

export interface HostGrant {
  /** The person the Home belongs to, whose user accounts the plugin may reach. */
  readonly ownerId: string;
  readonly plugin: string;
  readonly build: string;
  /** The person the plugin acts for, or null for its own work (hooks, background, migrations). */
  readonly caller: string | null;
  readonly purpose: PluginInput<"accountCredential">["purpose"];
  /** The account slots the build declares. */
  readonly slots: readonly Pick<AccountDeclaration, "name" | "owner" | "many">[];
  /** The plugin's links as the engine records them; only current ones are usable. */
  readonly links: Readonly<EngineAccountMetadata["links"]>;
  /**
   * Checked again before each capability call the invocation makes: the caller may still act on
   * this plugin and build. A failure refuses that call; the invocation itself ends on release.
   */
  readonly authorize?: () => Promise<void>;
  /**
   * The accounts the plugin reaches, in place of the engine's linked accounts. Only a plugin run
   * in isolation, with fake accounts and no links of the person's, is given its own.
   */
  readonly accounts?: HostAccountSeam;
}

type AccountPath =
  | "/capabilities/accounts/token"
  | "/capabilities/accounts/list"
  | "/capabilities/accounts/owners"
  | "/capabilities/accounts/rejected";

/** The callbacks that do not touch accounts: the same for every invocation. */
export type HostBaseHandlers = Omit<HostCapabilityHandlers, AccountPath>;

interface Live {
  readonly invocation: HostInvocation;
  readonly accounts: HostAccountSeam;
  readonly authorize: (() => Promise<void>) | undefined;
}

const ended = () => new Error("The plugin invocation ended.");

/** The invocations issued and not yet released: the only record of any invocation's authority. */
export class HostGrants {
  readonly #engine: Engine | undefined;
  readonly #live = new Map<string, Live>();

  constructor(engine?: Engine) {
    this.#engine = engine;
  }

  issue(grant: HostGrant): IssuedInvocation {
    const invocation: HostInvocation = {
      id: randomUUID(),
      caller: grant.caller,
      plugin: grant.plugin,
      build: grant.build,
      links: grant.links.filter(({ current }) => current).map(({ account }) => account),
    };
    let accounts = grant.accounts;
    if (!accounts) {
      if (!this.#engine) throw new Error("This host needs a private account service.");
      accounts = new PluginAccounts(this.#engine, {
        plugin: grant.plugin,
        build: grant.build,
        invocation: invocation.id,
        ownerId: grant.ownerId,
        caller: grant.caller,
        purpose: grant.purpose,
        slots: grant.slots,
        links: grant.links,
      });
    }
    this.#live.set(invocation.id, { invocation, accounts, authorize: grant.authorize });
    return {
      invocation,
      release: () => {
        this.#live.delete(invocation.id);
      },
    };
  }

  /** The live invocation a call names, only when its plugin and build are the ones issued. */
  resolve(stamp: Stamp): HostInvocation | undefined {
    const invocation = this.#live.get(stamp.invocation)?.invocation;
    return invocation && invocation.plugin === stamp.plugin && invocation.build === stamp.build
      ? invocation
      : undefined;
  }

  /**
   * The capability handlers the host's callbacks reach: account calls go to the invocation's own
   * seam, the rest to `base`, each only while the invocation is live and its admission holds.
   * Reports are accepted whenever the invocation is live: they say what already happened.
   */
  handlers(base: HostBaseHandlers): HostCapabilityHandlers {
    const admitted = async (invocation: HostInvocation) => {
      const entry = this.#live.get(invocation.id);
      if (entry?.invocation !== invocation) throw ended();
      await entry.authorize?.();
      if (this.#live.get(invocation.id) !== entry) throw ended();
      return entry;
    };
    const guarded =
      <I, O>(answer: (entry: Live, input: I, signal: AbortSignal) => Promise<O>) =>
      async (call: { invocation: HostInvocation; input: I }, signal: AbortSignal) => {
        const entry = await admitted(call.invocation);
        const output = await answer(entry, call.input, signal);
        signal.throwIfAborted();
        if (this.#live.get(call.invocation.id) !== entry) throw ended();
        return output;
      };
    return {
      "/capabilities/accounts/token": guarded((entry, input) => entry.accounts.token(input)),
      "/capabilities/accounts/list": guarded((entry, input) => entry.accounts.list(input)),
      "/capabilities/accounts/owners": guarded((entry, input) => entry.accounts.owners(input)),
      "/capabilities/accounts/rejected": guarded((entry, input) => entry.accounts.rejected(input)),
      "/capabilities/settings/read": guarded((entry, input, signal) =>
        base["/capabilities/settings/read"]({ invocation: entry.invocation, input }, signal),
      ),
      "/capabilities/pages/changed": guarded((entry, input, signal) =>
        base["/capabilities/pages/changed"]({ invocation: entry.invocation, input }, signal),
      ),
      "/capabilities/telemetry/export": guarded((entry, input, signal) =>
        base["/capabilities/telemetry/export"]({ invocation: entry.invocation, input }, signal),
      ),
      "/report": (call, signal) => {
        if (this.#live.get(call.invocation.id)?.invocation !== call.invocation) throw ended();
        return base["/report"](call, signal);
      },
      "/work-queued": (call, signal) => {
        if (this.#live.get(call.invocation.id)?.invocation !== call.invocation) throw ended();
        return base["/work-queued"](call, signal);
      },
    };
  }
}
