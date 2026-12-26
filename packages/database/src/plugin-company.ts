import {
  companyAsSubject,
  companyPluginKey,
  managedByCompany,
  noLongerProvidedBy,
  notAllowedBy,
  notAllowedByCompany,
  PluginSourceSchema,
  type CompanyPolicy,
  type UserId,
  whileSuspended,
} from "@opensteer/core";
import type { ChannelAccountId } from "@opensteer/channel-core";
import type { Kysely } from "kysely";
import { companyOf, type SharedCompany, type SharedCompanyInForce } from "./company.js";
import type { DatabaseSchema } from "./schema.js";

type Db = Kysely<DatabaseSchema>;

/** What a company says of one plugin on this Home, beside the person's own saved choices. */
export interface CompanyPluginStanding {
  /** The company gave it, so only the company changes it. */
  readonly managed: boolean;
  /** Nor can anybody remove it or turn it off. */
  readonly required: boolean;
  /** Why nothing of it runs now, as a finished sentence. Null while it may. */
  readonly refused: string | null;
}
const ordinary: CompanyPluginStanding = Object.freeze({
  managed: false,
  required: false,
  refused: null,
});

export const waitsForCompany = (policy: CompanyPolicy | null) =>
  whileSuspended(policy, "this plugin waits");

/** Whether what the rules do not name is what the company gives no more. */
const knowsRules = ({ rules, suspended }: SharedCompanyInForce) => rules !== null || !suspended;
/** Why nothing of any plugin runs while the Home answers nobody. */
const shut = ({ closed, held }: SharedCompanyInForce) =>
  closed ? (held ?? "This Home waits for its company.") : null;

/** Why no plugin of the person's own may be here or run; null while it may. */
export function ownPluginsRefused({ current, policy }: Pick<SharedCompany, "current" | "policy">) {
  return (current && shut(current)) ?? (policy?.only.has("plugins") ? notAllowedBy(policy) : null);
}

/**
 * Where a plugin stands with the company, from its `source`: the one rule that everything which
 * lists, runs or changes a plugin asks. Without a company there is nothing to ask. One the rules do
 * not name any more is refused from the moment they change, so nothing of it runs while it is still
 * being removed. One the person had before goes on as theirs, unless the company's secrets are still
 * in it. While the company is suspended all it gave is refused, and stays its own: a Home that
 * started like that cannot know what the rules name.
 */
export function companyPluginStanding(database: Db, source: unknown): CompanyPluginStanding {
  const company = companyOf(database);
  const { current, policy } = company;
  if (!current) return ordinary;
  const key = companyPluginKey(source);
  const entry = key === null ? undefined : current.rules?.plugins.get(key);
  if (key === null || (!entry && knowsRules(current) && isTheirsAgain(source)))
    return { ...ordinary, refused: ownPluginsRefused(company) };
  const gone = entry ? null : noLongerProvidedBy(policy, "this plugin");
  return {
    managed: true,
    required: entry?.required ?? !knowsRules(current),
    refused: shut(current) ?? (current.suspended ? waitsForCompany(policy) : gone),
  };
}

function isTheirsAgain(source: unknown): boolean {
  const read = PluginSourceSchema.safeParse(source).data;
  return read?.origin === "catalog" && read.company?.own === true && read.provided === undefined;
}

/** The person's plugins, or one, by standing; empty, and no statement, without a company. */
export async function companyPluginStandings(
  database: Db,
  owner: UserId,
  pluginId?: string,
): Promise<ReadonlyMap<string, CompanyPluginStanding>> {
  if (!companyOf(database).current) return new Map();
  let query = database.selectFrom("plugins").select(["id", "source"]).where("ownerId", "=", owner);
  if (pluginId !== undefined) query = query.where("id", "=", pluginId);
  const rows = await query.execute();
  return new Map(rows.map(({ id, source }) => [id, companyPluginStanding(database, source)]));
}

/** Why each plugin of the person's that the company keeps from running is, by plugin. */
export async function refusedPlugins(
  database: Db,
  owner: UserId,
): Promise<ReadonlyMap<string, string>> {
  return new Map(
    [...(await companyPluginStandings(database, owner))].flatMap(([id, { refused }]) =>
      refused === null ? [] : [[id, refused] as const],
    ),
  );
}

/** The saved rule as it counts now. What the person chose stays saved, for when the limit goes. */
export function ruleUnderCompany<
  Rule extends { decision: string; accountRules: readonly unknown[]; askUnlisted: boolean },
>(rule: Rule, { refused, required }: CompanyPluginStanding): Rule {
  if (refused !== null)
    return { ...rule, decision: "refuse", accountRules: [], askUnlisted: false };
  // The person turned it off before the company required it: on, and at its most careful.
  return required && rule.decision === "refuse" ? { ...rule, decision: "ask" } : rule;
}

/**
 * Why nothing goes in or out through the plugin installations that chats run through, by
 * installation. Only those it is so of; empty, and no statement, without a company.
 */
export async function chatRefusals(
  database: Db,
  chats: readonly { readonly pluginInstallationId: string | null }[],
): Promise<ReadonlyMap<string | null, string>> {
  const installations = chats.flatMap(({ pluginInstallationId: id }) => (id === null ? [] : [id]));
  if (!companyOf(database).current || !installations.length) return new Map();
  const rows = await database
    .selectFrom("pluginServers")
    .innerJoin("plugins", "plugins.id", "pluginServers.pluginId")
    .select(["pluginServers.installationId", "plugins.source"])
    .where("pluginServers.installationId", "in", installations)
    .execute();
  return new Map(
    rows.flatMap(({ installationId, source }) => {
      const { refused } = companyPluginStanding(database, source);
      return refused === null ? [] : [[installationId, refused] as const];
    }),
  );
}

/**
 * The chat accounts nothing goes in or out through while the company keeps their plugin from
 * running: what waits there goes on when it may run again.
 */
export async function refusedChatAccounts(database: Db): Promise<readonly ChannelAccountId[]> {
  if (!companyOf(database).current) return [];
  const accounts = await database
    .selectFrom("channelAccounts")
    .innerJoin("channelConnections", "channelConnections.id", "channelAccounts.connectionId")
    .select(["channelAccounts.id", "channelConnections.pluginInstallationId"])
    .where("channelConnections.pluginInstallationId", "is not", null)
    .where("channelAccounts.status", "!=", "revoked")
    .execute();
  const refused = await chatRefusals(database, accounts);
  return accounts.flatMap(({ id, pluginInstallationId }) =>
    refused.has(pluginInstallationId) ? [id] : [],
  );
}

/** Reads one plugin's source; null for none, and, with no statement, without a company. */
async function ofPlugin<T>(
  database: Db,
  pluginId: string,
  read: (source: unknown) => T,
): Promise<T | null> {
  if (!companyOf(database).current) return null;
  const row = await database
    .selectFrom("plugins")
    .select("source")
    .where("id", "=", pluginId)
    .executeTakeFirst();
  return row ? read(row.source) : null;
}

/** Why the company keeps this plugin from running; null while it may. */
export const companyRefusal = (database: Db, pluginId: string): Promise<string | null> =>
  ofPlugin(database, pluginId, (source) => companyPluginStanding(database, source).refused);

/**
 * Tells of a plugin's accounts, by the plugin's names for them, which the company provides. All of
 * them, while it cannot be known.
 */
export function companyProvides(database: Db, source: unknown): (account: string) => boolean {
  const { current } = companyOf(database);
  const key = current && companyPluginKey(source);
  if (!key) return () => false;
  const accounts = current.rules?.plugins.get(key)?.accounts ?? {};
  return (account) => !knowsRules(current) || Object.hasOwn(accounts, account);
}

/** What somebody but the company is about to do with a plugin, or with one account of it. */
type PluginAct =
  | "run"
  | "changed"
  | "renamed"
  /** To Opensteer's cloud, where anybody with the link opens it. */
  | "shared"
  | "removed"
  | "turned off"
  | { readonly account: string };

/** Refuses, with the reason, what the company does not let be done with a plugin of this source. */
export function assertPluginSourceAllowed(database: Db, source: unknown, act: PluginAct): void {
  const { current, policy } = companyOf(database);
  if (!current) return;
  const { managed, required, refused } = companyPluginStanding(database, source);
  const by = companyAsSubject(policy);
  if (managed && (act === "changed" || act === "renamed" || act === "shared"))
    throw managedByCompany(`${by} manages this plugin, so it can't be ${act} here.`);
  if (required && (act === "removed" || act === "turned off"))
    throw managedByCompany(
      knowsRules(current)
        ? `${by} requires this plugin, so it can't be ${act}.`
        : whileSuspended(policy, `this plugin can't be ${act}`),
    );
  // What starts nothing stays the person's to do.
  if (act === "renamed" || act === "removed" || act === "turned off") return;
  if (refused !== null) throw notAllowedByCompany(refused);
  if (typeof act === "object" && companyProvides(database, source)(act.account))
    throw managedByCompany(`${by} provides this account.`);
}

/** The same of a plugin by its ID; without a company it asks the database nothing. */
export async function assertPluginAllowed(
  database: Db,
  pluginId: string,
  act: PluginAct = "run",
): Promise<void> {
  await ofPlugin(database, pluginId, (source) => assertPluginSourceAllowed(database, source, act));
}
