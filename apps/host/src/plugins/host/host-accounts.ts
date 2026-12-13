import type { DatabaseSchema } from "@opensteer/database";
import { sql, type Kysely } from "kysely";
import { randomInt } from "node:crypto";
import { z } from "zod";
import type { AccountDeclaration, AccountOwner } from "@opensteer/plugin-framework/contract";
import {
  credentialGrant,
  type CallbackInput,
  type CallbackOutput,
  type CredentialGrant,
  type Stamp,
} from "@opensteer/plugin-host/protocol";
import {
  pluginOwnerId,
  PluginServiceError,
  type EngineAccountMetadata,
  type PluginInput,
  type PluginOutput,
} from "../engine-protocol.js";
import type { PluginService } from "../plugin-service.js";

type Engine = Pick<PluginService, "accountCredential" | "accountList" | "accountRejected">;
const personal = { caller: pluginOwnerId, mode: "automatic" } as const;

/** Supplied by the Home after checking the active build. Include only the links the
 * invocation may use. Hooks and background calls have no caller header but still have
 * a Home owner. Release the instance when the invocation ends. */
export interface PluginAccountInvocation extends Stamp {
  readonly ownerId: string;
  readonly caller: string | null;
  readonly purpose: PluginInput<"accountCredential">["purpose"];
  readonly slots: readonly Pick<AccountDeclaration, "name" | "owner" | "many">[];
  readonly links: Readonly<EngineAccountMetadata["links"]>;
}

const messages = {
  NotLinked: "That account is not linked for this call.",
  NotDeclared: "This plugin does not declare that account.",
  NeedsReconnection: "Reconnect this account before using it again.",
  Unavailable: "The linked account is unavailable.",
};

function deny(reason: keyof typeof messages): never {
  throw new PluginServiceError("forbidden", messages[reason], reason);
}

async function answer<T>(resolve: () => Promise<T>) {
  try {
    return { ok: true as const, value: await resolve() };
  } catch (error) {
    // Neither a decoder error nor a diagnostic from the engine can safely cross to a plugin.
    const tag = error instanceof PluginServiceError ? error.tag : undefined;
    const reason =
      tag === "NotLinked" || tag === "NotDeclared" || tag === "NeedsReconnection"
        ? tag
        : "Unavailable";
    return { ok: false as const, error: { reason, message: messages[reason] } };
  }
}

const projection = z.object({
  properties: z.record(z.string(), z.unknown()),
  required: z.array(z.string()),
});

function grantOf(linked: PluginOutput<"accountCredential">, generation: number): CredentialGrant {
  const { account, label, expiresAt, scopes } = linked;
  const { id, provider, fields, method, managed } = account;
  const auth = provider.auth[method];
  if (!auth || auth.raw !== undefined || account.drivePickerSelection) deny("Unavailable");
  if (auth.type !== "oauth2" && auth.type !== "secrets") deny("Unavailable");
  const { plain, request } = auth;
  const { properties, required } = projection.parse(
    auth.type === "oauth2" ? auth.response : auth.fields,
  );
  // The engine's JSON Schema allows extra properties, including token_type and
  // numeric expires_in. Only the declared fields belong to the plugin.
  const values = Object.fromEntries(
    Object.entries(fields).filter(([name]) => Object.hasOwn(properties, name)),
  );
  if (required.some((name) => !Object.hasOwn(values, name))) deny("Unavailable");
  const primary =
    auth.type === "oauth2"
      ? "access_token"
      : required.find((field) => !(Array.isArray(plain) && plain.includes(field)));
  // The engine has already intersected the provider with this account's grants.
  // The plugin's description cannot widen the hosts or replace a managed placement.
  const grant = credentialGrant.parse({
    accountId: id,
    generation,
    label,
    method,
    provider: provider.name,
    fields: values,
    primary,
    hosts: provider.hosts,
    ...(plain === undefined ? {} : { plain }),
    ...(request === undefined ? {} : { request }),
    ...(managed === undefined ? {} : { managed }),
    expiresAt,
    ...(scopes === null ? {} : { scopes }),
  });
  if (!Object.hasOwn(grant.fields, grant.primary) || grant.plain?.includes(grant.primary))
    deny("Unavailable");
  return grant;
}

/** Temporary bridge until accounts move into the Home. An accounts-only engine
 * installation under this plugin id lets both plugin formats share one account service. */
export class PluginAccounts {
  /** Temporary bridge while the engine owns accounts. An approval must bind
   * the saved consent and credential generation even when the engine sleeps.
   * installed and accountList expose neither generation nor saved consent. */
  static async selection(database: Kysely<DatabaseSchema>, plugin: string) {
    return (
      await sql<{
        account: string;
        requirement: string;
        scope: string;
        consent: string;
        label: string;
        generation: number;
      }>`
      select l.account,l.requirement,l.scope,l.consent,a.label,a.credential_generation as generation
      from plugin_engine.opensteer_account_links l join plugin_engine.plugin_engine_accounts a on a.id=l.account
      where l.app=${plugin} order by l.requirement,l.created_at,l.account`.execute(database)
    ).rows;
  }
  /** Temporary bridge: the links the engine keeps for one host plugin, or none without its
   * accounts-only installation. */
  static async links(
    engine: Pick<PluginService, "installed">,
    plugin: string,
    signal?: AbortSignal,
  ): Promise<EngineAccountMetadata["links"] | undefined> {
    const installed = await engine.installed({ plugins: [plugin] }, personal, signal);
    return installed.find((detail) => detail.plugin.id === plugin)?.links;
  }

  /** Temporary bridge: the label the engine keeps for one linked account of a host plugin. */
  static async label(
    engine: Pick<PluginService, "accountList">,
    link: PluginInput<"accountList"> & { readonly account: string },
  ) {
    const { plugin, requirement, scope } = link;
    const { accounts } = await engine.accountList({ plugin, requirement, scope }, personal);
    return accounts.find(({ account }) => account === link.account)?.label ?? "";
  }

  /** Temporary bridge: the requirements, readiness and links a running engine keeps for host
   * plugins, read without waking it. */
  static ready(
    engine: Pick<PluginService, "installedIfReady">,
    plugins: readonly string[],
    signal?: AbortSignal,
  ): Promise<PluginOutput<"installed">> {
    if (!plugins.length) return Promise.resolve([]);
    return engine.installedIfReady({ plugins: [...plugins] }, personal, signal);
  }

  readonly #engine: Engine;
  readonly #call: PluginAccountInvocation;
  readonly #issued = new Map<number, { requirement: string; account: string; token: string }>();

  constructor(engine: Engine, invocation: PluginAccountInvocation) {
    this.#engine = engine;
    this.#call = invocation;
  }

  /** Call after activating an accounts-only deployment, in the per-plugin command
   * queue. The engine hides obsolete slots but keeps their links for rollback.
   * Unlink them through the normal account fence and purge, leaving links that
   * merely need renewed consent for a still-declared slot alone. */
  static async reconcile(
    engine: Pick<PluginService, "installed" | "unlinkAccount">,
    plugin: string,
  ) {
    const [active] = await engine.installed({ plugins: [plugin] }, personal);
    if (!active || active.plugin.id !== plugin) deny("Unavailable");
    for (const { requirement, scope, account } of active.links) {
      if (active.plugin.requirements.accounts[requirement]?.scope !== scope)
        await engine.unlinkAccount({ plugin, requirement, scope, account }, personal);
    }
  }

  #slot(stamp: Stamp, name: string, owner?: AccountOwner) {
    const call = this.#call;
    if (
      stamp.plugin !== call.plugin ||
      stamp.build !== call.build ||
      stamp.invocation !== call.invocation ||
      (call.caller !== null && call.caller !== call.ownerId)
    )
      deny("NotLinked");
    const slot = call.slots.find((entry) => entry.name === name);
    if (!slot) deny("NotDeclared");
    if (
      owner &&
      (owner.kind !== slot.owner || (owner.kind === "user" && owner.userId !== call.ownerId))
    )
      deny("NotLinked");
    const target = { plugin: call.plugin, requirement: slot.name, scope: slot.owner };
    const allowed = call.links
      .filter(
        (link) =>
          link.current && link.scope === target.scope && link.requirement === target.requirement,
      )
      .map((link) => link.account);
    return { target, allowed, many: slot.many };
  }

  async token(
    input: CallbackInput<"/capabilities/accounts/token">,
  ): Promise<CallbackOutput<"/capabilities/accounts/token">> {
    return answer(async () => {
      const { account, use } = input;
      const { target, allowed, many } = this.#slot(input, account.name, account.owner);
      if (use.caller !== this.#call.caller || use.invocation !== this.#call.invocation)
        deny("NotLinked");
      const id = account.accountId ?? (many ? undefined : allowed.at(-1));
      if (!id || !allowed.includes(id)) deny("NotLinked");
      const linked = await this.#engine.accountCredential(
        { ...target, account: id, purpose: this.#call.purpose },
        personal,
      );
      if (linked.account.id !== id) deny("NotLinked");

      // The worker opens a rejected handle with rejectedCredential and sends only
      // accountId and generation. The engine's generation survives OAuth refresh,
      // so give each issuance a distinct number and retain its primary value only
      // for this invocation. A stale rejection then reaches the engine with the
      // actual refused token, without sending a secret back over the callback.
      let generation = randomInt(2 ** 48 - 1);
      while (this.#issued.has(generation)) generation = randomInt(2 ** 48 - 1);
      const grant = grantOf(linked, generation);
      this.#issued.set(generation, {
        requirement: target.requirement,
        account: id,
        token: grant.fields[grant.primary]!,
      });
      return grant;
    });
  }

  async #listed(stamp: Stamp, name: string, owner?: AccountOwner) {
    const { target, allowed, many } = this.#slot(stamp, name, owner);
    const result = await this.#engine.accountList(target, personal);
    const accounts = result.accounts
      .filter(({ account }) => allowed.includes(account))
      .map(({ account, label }) => ({ accountId: account, label }));
    return { target, accounts, many };
  }

  async list(
    input: CallbackInput<"/capabilities/accounts/list">,
  ): Promise<CallbackOutput<"/capabilities/accounts/list">> {
    return answer(async () => {
      const { accounts } = await this.#listed(input, input.name, input.owner);
      return { accounts, url: null };
    });
  }

  async owners(
    input: CallbackInput<"/capabilities/accounts/owners">,
  ): Promise<CallbackOutput<"/capabilities/accounts/owners">> {
    return answer(async () => {
      const { accounts, target, many } = await this.#listed(input, input.name);
      const owner: AccountOwner =
        target.scope === "user" ? { kind: "user", userId: this.#call.ownerId } : { kind: "app" };
      return accounts.map(({ accountId, label }) => ({
        owner,
        label,
        ...(many ? { accountId } : {}),
      }));
    });
  }

  async rejected(
    input: CallbackInput<"/capabilities/accounts/rejected">,
  ): Promise<CallbackOutput<"/capabilities/accounts/rejected">> {
    return answer(async () => {
      const { account, accountId, generation } = input;
      const { target, allowed } = this.#slot(input, account.name, account.owner);
      const issued = this.#issued.get(generation);
      if (
        !issued ||
        issued.requirement !== target.requirement ||
        issued.account !== accountId ||
        (account.accountId !== undefined && account.accountId !== accountId) ||
        !allowed.includes(accountId)
      )
        deny("NotLinked");
      return this.#engine.accountRejected(
        { ...target, account: issued.account, token: issued.token },
        personal,
      );
    });
  }
}
