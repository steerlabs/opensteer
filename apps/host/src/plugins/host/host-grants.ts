/**
 * The invocations the Home issues to plugin code, each with the one account seam it may use. A
 * capability call is answered only for an invocation issued here, with that invocation's links.
 */
import type { AccountDeclaration } from "@opensteer/plugin-framework/contract";
import type { EngineAccountMetadata, PluginInput } from "../engine-protocol.js";
import type { PluginService } from "../plugin-service.js";
import type { HostInvocation, HostInvocations, IssuedInvocation } from "./host-capabilities.js";
import { PluginAccounts } from "./host-accounts.js";

type Engine = Pick<PluginService, "accountCredential" | "accountList" | "accountRejected">;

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
  /** Given only to reissue an invocation the host already holds. */
  readonly id?: string;
}

export class HostGrants {
  readonly #invocations: HostInvocations;
  readonly #engine: () => Engine;
  readonly #accounts = new Map<string, { invocation: HostInvocation; accounts: PluginAccounts }>();
  readonly #background = new Map<string, IssuedInvocation>();

  /** `engine` is read on each use: the plugin engine is built after the host's services. */
  constructor(invocations: HostInvocations, engine: () => Engine) {
    this.#invocations = invocations;
    this.#engine = engine;
  }

  issue(grant: HostGrant): IssuedInvocation {
    const issued = this.#invocations.issue({
      ...(grant.id === undefined ? {} : { id: grant.id }),
      caller: grant.caller,
      plugin: grant.plugin,
      build: grant.build,
      links: grant.links.filter(({ current }) => current).map(({ account }) => account),
    });
    const { invocation } = issued;
    const accounts = new PluginAccounts(this.#engine(), {
      plugin: grant.plugin,
      build: grant.build,
      invocation: invocation.id,
      ownerId: grant.ownerId,
      caller: grant.caller,
      purpose: grant.purpose,
      slots: grant.slots,
      links: grant.links,
    });
    this.#accounts.set(invocation.id, { invocation, accounts });
    return {
      invocation,
      release: () => {
        if (this.#accounts.get(invocation.id)?.invocation === invocation)
          this.#accounts.delete(invocation.id);
        issued.release();
      },
    };
  }

  /** The account seam of a live invocation, only for the very invocation it was issued with. */
  accounts(invocation: HostInvocation): PluginAccounts | undefined {
    const entry = this.#accounts.get(invocation.id);
    return entry?.invocation === invocation ? entry.accounts : undefined;
  }

  /**
   * Issues the plugin's background invocation, which the host's alarms report under until the
   * next activation, in place of the one before. Its id stays the plugin's, so a reissue after
   * the Home restarts names what the host already holds.
   */
  background(grant: Omit<HostGrant, "caller" | "purpose" | "id">): IssuedInvocation {
    this.#background.get(grant.plugin)?.release();
    const issued = this.issue({
      ...grant,
      caller: null,
      purpose: "call",
      id: backgroundInvocation(grant.plugin),
    });
    this.#background.set(grant.plugin, issued);
    return issued;
  }

  /** Ends the plugin's background invocation: its alarms report to no one until it is reissued. */
  endBackground(plugin: string): void {
    this.#background.get(plugin)?.release();
    this.#background.delete(plugin);
  }
}

export const backgroundInvocation = (plugin: string) => `background:${plugin}`;
