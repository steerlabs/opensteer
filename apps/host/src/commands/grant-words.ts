import {
  agentGrantAllows,
  agentGrantBeyond,
  agentGrantHolds,
  agentGrantResourceKey,
  allTools,
  desktopAppKey,
  deviceThingKey,
  givesNothing,
  grantedResource,
  intersectToolNames,
  threadAccessModeAtMost,
  type AgentGrant,
  type AgentGrantResource,
  type AgentGrantTarget,
  type DesktopAppIdentity,
  type ThreadAccessMode,
  type ToolScope,
} from "@opensteer/core";
import { standing, type AccessRuleChange, type AccessStanding } from "@opensteer/database";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import {
  accessChangeTarget,
  accessNames,
  controlWarning,
  gainsControl,
  controlWords,
  toolLimitWords,
  allBrowsersAccessWarning,
  browserProfileAccessWarning,
  computerBrowsersAccessWarning,
  type AccessChange,
  type AccessTarget,
} from "@opensteer/protocol";
import { commandReviewText, nameList as list } from "@opensteer/protocol/command-review";
import { capital, CardWords, each, Sent, type EntryWords } from "./card-words.js";

interface Connection {
  readonly grant: AgentGrant;
  readonly accessMode: ThreadAccessMode;
}

/** As much as a card's first sentence holds. */
const limit = 1_000;

const tasks = "your tasks, including files and commands on the main computer";
const none = { scope: "selected", tasks: false, resources: [] } as const satisfies AgentGrant;

const line = (text: string) => `${capital(text)}.`;

/** One thing a card says it could use, would lose or keeps. */
interface Item {
  /** Which entry of a grant it is from: one plugin's are together under its name. */
  readonly of?: string;
  readonly what: string;
  /** Stays with this browser or computer, also when other things follow. */
  readonly warning?: string;
  /** Of a plugin with accounts, which: an account, or the tools that need none. */
  readonly who?: string;
  /** What it can do there, where that needs saying. */
  readonly can?: string;
}
const itemWords = ({ can, what, who }: Item) =>
  `${what}${who ? `, ${who}` : ""}${can ? `: ${can}` : ""}`;

/**
 * A lead with the one thing it is about in the same sentence, or a heading over a line for each. A
 * plugin that has several is named once, with a line for each account under it.
 */
function block(lead: string, items: readonly Item[]): string[] {
  const sentence = `${lead} ${itemWords(items[0]!)}.`;
  if (items.length === 1 && sentence.length <= limit)
    return items[0]!.warning ? [sentence, items[0]!.warning] : [sentence];
  const lines = [lead];
  items.forEach((item, index) => {
    const beside = (other: Item | undefined) =>
      item.of !== undefined &&
      item.who !== undefined &&
      other?.who !== undefined &&
      other.of === item.of;
    const [before, after] = [beside(items[index - 1]), beside(items[index + 1])];
    if (after && !before) lines.push(`• ${capital(item.what)}`);
    lines.push(
      before || after
        ? `– ${capital(itemWords({ ...item, what: item.who!.replace(/^account (?=“)/u, ""), who: "" }))}`
        : `• ${capital(itemWords(item))}${item.warning ? `. ${item.warning}` : ""}`,
    );
  });
  return lines;
}

/** How it works, as its own page says it. */
const modeWords: Readonly<Record<ThreadAccessMode, string>> = {
  "approval-required": "asks you before each change",
  "auto-accept-edits": "edits files without asking, and asks before other changes",
  auto: "asks before direct changes, and approves routine actions in its tasks",
  "full-access": "makes changes without asking you",
};

/**
 * What a connection could use, for the person who is asked: every thing of the grant as it is
 * sent, which is as it is stored, once. First what is more than it holds now, then how it works,
 * what goes, and the rest it keeps. `change` is the same grants as the Home holds them, and only
 * tells more from less. `gives` is the first line where it gets anything, `lines` the others.
 */
export async function connectionWords(
  who: string,
  sent: {
    readonly grant?: Sent<AgentGrant> | undefined;
    readonly accessMode?: Sent<ThreadAccessMode> | undefined;
  },
  change: {
    /** Undefined where there is none yet. */
    readonly before: Connection | undefined;
    readonly after: Pick<Connection, "grant">;
    /** The agent whose Disconnect ends it now, and would not any more. */
    readonly freedFrom?: string | null;
    /** The grant as it is stored now, with what gives nothing or less at the moment. */
    readonly stored?: AgentGrant | undefined;
  },
  card: CardWords,
): Promise<{ readonly gives: string | null; readonly lines: string[] }> {
  const { before, freedFrom } = change;
  const { accessMode: mode, grant } = sent;
  const { kept, more } = grant ? await grantWords(grant, change, card) : { kept: [], more: [] };
  const raised = mode && before && !threadAccessModeAtMost(mode.value, before.accessMode);
  const how: string[] = [];
  if (mode) {
    card.say(mode);
    const now = before && !raised && threadAccessModeAtMost(before.accessMode, mode.value);
    how.push(`${!before ? "It" : now ? "It still" : "From now on it"} ${modeWords[mode.value]}.`);
  }
  // Of a grant that names its things, the last of these says that there is nothing else.
  const only = grant?.value.scope === "selected";
  const first = !before && grant !== undefined;
  const given = first ? [...more, ...kept] : more;
  const warnings = new Set<string>();
  // Also where the words say only that it keeps its access: under a new agent it may do more with it.
  const held = before?.grant ?? none;
  const delta = agentGrantBeyond(change.after.grant, held);
  if (delta.everything) warnings.add(controlWords.everything);
  for (const row of delta.resources) {
    let target: AgentGrantTarget | null = row.kind === "device-thing" ? row : null;
    if (row.kind === "device-apps") warnings.add(controlWords.apps);
    if (row.kind === "device") {
      const { deviceId } = row;
      const platform = (await card.find({ kind: "device", id: deviceId }))?.platform;
      if (platform === "ios" || platform === "android")
        target = { kind: "device-thing", deviceId, thing: "screen" };
      else if (platform === "macos" || platform === "windows" || platform === "linux") {
        if (!agentGrantHolds(held, { kind: "device-apps", deviceId }))
          warnings.add(controlWords.apps);
      } else warnings.add(controlWords.everything);
    }
    if (target && gainsControl(held, change.after.grant, target)) {
      const warning = controlWarning(target);
      if (warning) warnings.add(warning);
    }
  }
  const widens = [
    ...(given.length ? block(first ? "It could use" : "It could also use", given) : []),
    ...(raised ? how : []),
    ...(freedFrom
      ? [
          `This ${who} would keep its access after you disconnect ${await card
            .aside()
            .name({ kind: "connection", id: freedFrom }, "its agent")}, which ends it now.`,
        ]
      : []),
  ];
  const lost =
    before && grant ? await lostWords(before.grant, change.after.grant, card.aside()) : [];
  const stays = first ? "It could use" : "It keeps";
  return {
    gives: widens[0] ?? null,
    lines: [
      ...widens.slice(1),
      ...(warnings.has(controlWords.everything) ? [controlWords.everything] : warnings),
      ...(raised ? [] : how),
      ...(lost.length ? block("It would lose", lost) : []),
      ...(!first && kept.length ? block("It keeps", kept) : []),
      ...(only ? [`${stays} nothing${given.length || kept.length ? " else" : ""}.`] : []),
    ],
  };
}

type SelectedGrant = Extract<AgentGrant, { scope: "selected" }>;
type ToolGrant = Extract<AgentGrantResource, { kind: "plugin" | "device-thing" }>;
type PluginGrant = Extract<ToolGrant, { kind: "plugin" }>;
type Terms = Pick<ToolGrant, "access" | "tools">;
const hasTools = (entry: AgentGrantResource): entry is ToolGrant =>
  entry.kind === "plugin" || entry.kind === "device-thing";

/** Each thing of a grant as it is sent: what is more than it holds now, and what is not. */
async function grantWords(
  grant: Sent<AgentGrant>,
  change: Parameters<typeof connectionWords>[2],
  card: CardWords,
): Promise<{ readonly more: Item[]; readonly kept: Item[] }> {
  const held = change.before?.grant ?? none;
  const stored = change.stored ?? none;
  const more: Item[] = [];
  const kept: Item[] = [];
  card.say(grant.at("scope"));
  if (grant.value.scope === "everything") {
    const what = `${card.later("everything", "things")} you allow, except browsers made for other agents`;
    if (held.scope === "everything") kept.push({ what });
    else more.push({ what, warning: allBrowsersAccessWarning });
    return { more, kept };
  }
  const { after } = change;
  const sent = grant as Sent<SelectedGrant>;
  // Without them, "nothing else" says so.
  card.say(sent.at("tasks"));
  card.say(sent.at("resources"));
  if (sent.value.tasks)
    (held.scope === "everything" || held.tasks ? kept : more).push({ what: tasks });
  for (const id of each(sent.at("files"))) {
    const had =
      agentGrantAllows(stored, { kind: "shell", deviceId: id.value }, "read") ||
      agentGrantAllows(held, { kind: "shell", deviceId: id.value }, "read");
    (had ? kept : more).push({
      what: `files and commands on ${await card.entry(id, (words) => words.device(id))}`,
    });
  }
  const wider: AgentGrantResource[] = [];
  for (const entry of each(sent.at("resources"))) {
    const { value } = entry;
    // What is saved is its own already, also where it holds less of it now: on a device that is
    // gone, or because its agent has less.
    const isWider =
      !agentGrantHolds(held, value) &&
      ((value.kind === "browser-profile" && stored.scope === "everything") ||
        !agentGrantHolds(stored, value));
    if (isWider) wider.push(value);
    const had = isWider && hasTools(value) ? grantedResource(held, value) : undefined;
    const items = await card.entry(entry, (words) => entryWords(entry, words, had));
    // A whole computer includes profiles added later, even when only its guest browser exists.
    const warning =
      value.kind === "browser-profile"
        ? browserProfileAccessWarning
        : value.kind === "device" &&
            after.grant.scope === "selected" &&
            after.grant.resources.some(
              (r) => r.kind === "guest-browser" && r.deviceId === value.deviceId,
            )
          ? computerBrowsersAccessWarning
          : null;
    for (const { more: isMore, ...item } of items) {
      if (isWider && isMore) more.push(warning ? { ...item, warning } : item);
      else kept.push(item);
    }
  }
  // An entry that held a thing back is gone: what it had less of comes with the rest.
  const named = new Set(sent.value.resources.map(agentGrantResourceKey));
  for (const entry of agentGrantBeyond(after.grant, held).resources) {
    const key = agentGrantResourceKey(entry);
    if (named.has(key) || !hasTools(entry)) continue;
    if (agentGrantHolds({ ...none, resources: wider }, entry)) continue;
    named.add(key);
    const less = new Sent(entry);
    more.push(...(await card.entry(less, (words) => entryWords(less, words))));
  }
  return { more, kept };
}

/** What it holds now, as data, that words can't say: what to know beside those of a change of it. */
export async function grantBesideWords(grant: AgentGrant, find: CardWords["find"]) {
  const card = new CardWords(find);
  await grantWords(new Sent(grant, ""), { before: undefined, after: { grant } }, card);
  return commandReviewText(grant, card.paths({ ...grant }));
}

/** What an entry is about. */
async function thing(entry: Sent<AgentGrantResource>, words: EntryWords): Promise<string> {
  const { value } = entry;
  words.say(entry.at("kind"));
  switch (value.kind) {
    case "browser-profile": {
      const sent = entry as Sent<typeof value>;
      const id = { kind: "browser-profile", id: value.profileId } as const;
      const profile = await words.name(id, "", sent.at("profileId"));
      return profile ? `the browser profile ${profile}` : "a browser profile (shown below)";
    }
    case "device":
      return `${words.card.later("everything", "things")} on ${await words.device((entry as Sent<typeof value>).at("deviceId"))}, except browsers made for other agents`;
    case "device-apps":
      return `${words.card.later("every app", "apps")} you allow on ${await words.device((entry as Sent<typeof value>).at("deviceId"))}`;
    case "guest-browser":
      return `Opensteer’s browser on ${await words.device((entry as Sent<typeof value>).at("deviceId"))}`;
    case "device-thing": {
      const sent = entry as Sent<typeof value>;
      const { app, deviceId, thing } = value;
      const what = app
        ? appWords(sent.at("app") as Sent<DesktopAppIdentity>, words)
        : deviceThingWords({ kind: thing, deviceId } as DeviceTarget);
      // An app's is made of its identity, which is said whole for a Mac app only.
      if (!app || (isMacApp(app) && deviceThingKey(app) === thing)) words.say(sent.at("thing"));
      return `${what} on ${await words.device(sent.at("deviceId"))}`;
    }
    case "plugin": {
      const target = (entry as Sent<typeof value>).at("target");
      words.say(target.at("kind"), value.target.kind === "installed");
      return pluginWords(target.at("pluginId"), target.at("deviceId"), words);
    }
  }
}

async function pluginWords(
  pluginId: Sent<string>,
  deviceId: Sent<string | undefined>,
  words: EntryWords,
): Promise<string> {
  const id = { kind: "plugin", id: pluginId.value } as const;
  const plugin = await words.name(id, "a plugin (shown below)", pluginId);
  return deviceId.value ? `${plugin} on ${await words.device(deviceId as Sent<string>)}` : plugin;
}

/** What it may do with one account, with none (`null`), or, without either, with every one. */
function termsWith(
  row: AgentGrantResource | undefined,
  account?: string | null,
): Terms | undefined {
  // A whole device gives all of what is on it.
  if (!row || !hasTools(row)) return row && { access: "read-write" };
  if (row.kind !== "plugin" || !row.accounts || account === null) return row;
  const own = row.accounts.find(({ accountId }) => accountId === account);
  return own && { access: own.access, tools: intersectToolNames(row.tools, own.tools) };
}

/** Whether these allow anything those don't. */
const exceeds = (terms: Terms, those: Terms | undefined) =>
  !givesNothing(terms) &&
  (!those ||
    (terms.access === "read-write" && those.access === "read") ||
    (those.tools !== undefined && !terms.tools?.every((name) => those.tools!.includes(name))));

const noAccount = "tools that need no account";

/**
 * An entry as it is sent, in the few words of each thing it gives: for each account by itself, and
 * for the tools that need none where they are not the same. `more` than what it `had`.
 */
async function entryWords(
  entry: Sent<AgentGrantResource>,
  words: EntryWords,
  had?: AgentGrantResource,
): Promise<(Item & { readonly more: boolean })[]> {
  const { value } = entry;
  const about = { of: agentGrantResourceKey(value), what: await thing(entry, words) };
  if (!hasTools(value)) return [{ ...about, more: true }];
  const sent = entry as Sent<ToolGrant>;
  const access = sent.at("access");
  const tools = sent.at("tools");
  if (value.kind === "device-thing" && (value.app || value.thing === "screen") && !value.tools) {
    words.say(access);
    const can = value.access === "read" ? { can: "it can only look" } : {};
    return [{ ...about, ...can, more: exceeds(value, termsWith(had)) }];
  }
  const accounts = value.kind === "plugin" ? (sent as Sent<PluginGrant>).at("accounts") : undefined;
  if (!accounts?.value?.length) {
    if (accounts?.value) words.say(accounts);
    const can = toolWords(access, tools, words);
    let who = {};
    if (accounts?.value) who = { who: "no account" };
    else if (value.kind === "plugin" && !value.target.deviceId) {
      // A plugin that takes none has no accounts to speak of, until a version of it does.
      const { pluginId: id } = value.target;
      if ((await words.card.find({ kind: "plugin", id }))?.takesAccounts === false)
        words.card.accountsLater(about.what);
      else who = { who: words.card.later("every account", "accounts") };
    }
    return [{ ...about, ...who, can, more: exceeds(value, termsWith(had)) }];
  }
  const { pluginId } = (value as PluginGrant).target;
  const items: (Item & { readonly more: boolean })[] = [];
  for (const row of each(accounts)) {
    const { accountId, tools: own } = row.value;
    items.push({
      ...about,
      who: await words.account(pluginId, row.at("accountId")),
      // Its own list holds within the plugin's.
      can: own
        ? toolWords(row.at("access"), row.at("tools"), words, { within: value.tools })
        : toolWords(row.at("access"), tools, words),
      more: exceeds(termsWith(value, accountId)!, termsWith(had, accountId)),
    });
  }
  // The plugin's own terms hold without any of them too.
  items.push({
    ...about,
    who: noAccount,
    can: toolWords(access, tools, words, { alone: true }),
    more: exceeds(value, termsWith(had, null)),
  });
  return items;
}

const toolList = (names: readonly string[]) =>
  `the tool${names.length === 1 ? "" : "s"} ${list(names)}`;

/**
 * What it can do with which tools; of a list, those that are also `within` another one. `alone`
 * after words that are about tools already.
 */
function toolWords(
  access: Sent<Terms["access"]>,
  tools: Sent<readonly string[] | undefined>,
  words: EntryWords,
  {
    alone,
    within,
  }: { readonly alone?: boolean; readonly within?: readonly string[] | undefined } = {},
): string {
  const reads = access.value === "read";
  const names = each(tools).filter(({ value }) => !within || within.includes(value));
  // Of no tools, these words don't say how much they could do.
  words.say(access, !tools.value || names.length > 0);
  const read = alone ? "only to read" : "can only read";
  if (!tools.value) return words.card.later(reads ? read : alone ? "all" : "all tools", "tools");
  // As one value, where it is empty.
  words.say(tools);
  if (!names.length) return alone ? "none" : "no tools";
  const said = names.map((name) => words.quoted(name));
  return reads ? `${read}, with ${toolList(said)}` : `only ${alone ? list(said) : toolList(said)}`;
}

/** What it holds now and would not any more. Nothing of the command is in it. */
async function lostWords(
  before: AgentGrant,
  after: AgentGrant,
  words: EntryWords,
): Promise<Item[]> {
  const beyond = agentGrantBeyond(before, after);
  if (beyond.everything) return [{ what: "everything else you allow" }];
  const gone = [
    ...new Map(beyond.resources.map((entry) => [agentGrantResourceKey(entry), entry])).values(),
  ];
  const items: Item[] = beyond.tasks ? [{ what: tasks }] : [];
  for (const id of beyond.files)
    items.push({ what: `files and commands on ${await words.device(new Sent(id))}` });
  for (const entry of gone) {
    // What a whole device covers goes with it.
    if (gone.some((o) => o !== entry && agentGrantHolds({ ...none, resources: [o] }, entry)))
      continue;
    const left = hasTools(entry) ? grantedResource(after, entry) : undefined;
    if (hasTools(entry) && left && !givesNothing(left))
      items.push(...(await lessWords(entry, left, words)));
    else if (entry.kind === "device" && hasSomeOf(after, entry.deviceId))
      items.push({ what: `everything else on ${await words.device(new Sent(entry.deviceId))}` });
    else items.push({ what: await thing(new Sent(entry), words) });
  }
  return items;
}

/** Whether a grant still gives anything there, short of the whole device. */
const hasSomeOf = (grant: AgentGrant, deviceId: string) =>
  grant.scope === "selected" &&
  (grant.files?.includes(deviceId) ||
    grant.resources.some(
      (row) =>
        !givesNothing(row) &&
        (row.kind === "plugin" ? row.target.deviceId : "deviceId" in row && row.deviceId) ===
          deviceId,
    ));

/** What goes of a plugin or a thing it still has some of: accounts, or what it can do with one. */
async function lessWords(
  from: ToolGrant,
  to: AgentGrantResource,
  words: EntryWords,
): Promise<Item[]> {
  const about = {
    of: agentGrantResourceKey(from),
    what: await thing(new Sent<AgentGrantResource>(from), words),
  };
  const lost = (terms: Terms, left: Terms | undefined, who?: string): Item[] => {
    if (!exceeds(terms, left)) return [];
    if (left && !givesNothing(left))
      return [{ ...about, ...(who ? { who } : {}), can: fewerWords(terms, left, words) }];
    // Beside others that keep something, a name alone would not say that all of it goes.
    return [who ? { ...about, who, can: who === noAccount ? "all of them" : "all of it" } : about];
  };
  if (from.kind !== "plugin") return lost(from, termsWith(to));
  const { pluginId } = from.target;
  const account = (accountId: string) => words.account(pluginId, new Sent(accountId));
  const kept = to.kind === "plugin" ? to.accounts : undefined;
  const items: Item[] = [];
  for (const { accountId } of from.accounts ?? kept ?? [])
    items.push(
      ...lost(termsWith(from, accountId)!, termsWith(to, accountId), await account(accountId)),
    );
  if (!from.accounts) {
    const others = await Promise.all((kept ?? []).map(({ accountId }) => account(accountId)));
    items.push(
      ...lost(
        from,
        termsWith(to),
        others.length
          ? `every account but ${list(others.map((name) => name.replace(/^account /u, "")))}`
          : undefined,
      ),
    );
  }
  if (from.accounts || kept) items.push(...lost(from, termsWith(to, null), noAccount));
  return items;
}

/** Of what it could do, what goes: said as what it can do from now on, or as the tools that go. */
function fewerWords(from: Terms, to: Terms, words: EntryWords): string {
  const quoted = (names: readonly string[]) => names.map((name) => words.quoted(new Sent(name)));
  const gone = to.tools && from.tools?.filter((name) => !to.tools!.includes(name));
  if (from.access === "read-write" && to.access === "read")
    return `it can only read from now on${
      to.tools && (!gone || gone.length) ? `, with ${toolList(quoted(to.tools))}` : ""
    }`;
  return gone ? toolList(quoted(gone)) : `every tool but ${list(quoted(to.tools ?? []))}`;
}

const isMacApp = (app: DesktopAppIdentity) => !("platform" in app) || app.platform === "macos";

/**
 * A desktop app as the agent named it. A Mac app with what tells it from another of that name; of
 * any other its platform, and the rest is shown.
 */
function appWords(app: Sent<DesktopAppIdentity>, words: EntryWords): string {
  const { value } = app;
  const name = words.quoted(app.at("displayName"));
  if ("platform" in value && value.platform !== "macos") {
    words.say((app as Sent<typeof value>).at("platform"));
    // Where the rest of it is not shown, what it is known by.
    const id = app.path === null ? ` (${words.quoted(new Sent(desktopAppKey(value)))})` : "";
    return `the ${value.platform === "windows" ? "Windows" : "Linux"} app ${name}${id}`;
  }
  const mac = app as Sent<Extract<DesktopAppIdentity, { bundleId: string }>>;
  // An identifier of only these characters can't pass for anything else, and needs no quotes.
  const identifier = (sent: Sent<string>) => {
    if (!/^[\w.-]+$/u.test(sent.value)) return words.quoted(sent);
    words.say(sent);
    return sent.value;
  };
  const team = mac.at("teamId");
  if (team.value === null) words.say(team);
  // Apple's own apps have none, and neither has one that nobody signed.
  const signed = team.value === null ? "no team ID" : `team ${identifier(team as Sent<string>)}`;
  return `${name} (${identifier(mac.at("bundleId"))}, ${signed})`;
}

/** What a rule is about, as one thing. */
export async function accessSubjectWords(
  target: Sent<AccessTarget>,
  words: EntryWords,
): Promise<string> {
  const { value } = target;
  words.say(target.at("kind"));
  if (value.kind === "plugin") {
    const sent = target as Sent<typeof value>;
    const source = sent.at("source") as Sent<{
      kind: (typeof value)["source"]["kind"];
      deviceId?: string;
      accountId?: string;
    }>;
    words.say(source.at("kind"));
    const plugin = await pluginWords(sent.at("pluginId"), source.at("deviceId"), words);
    const account = source.at("accountId");
    if (account.value === undefined) return plugin;
    const name = await words.account(value.pluginId, account as Sent<string>);
    return `${plugin} with ${name.replace(/^account/u, "the account")}`;
  }
  const device = await words.device((target as Sent<typeof value>).at("deviceId"));
  switch (value.kind) {
    case "device":
      return device;
    case "app":
      return `${appWords((target as Sent<typeof value>).at("app"), words)} on ${device}`;
    case "apps":
      return `Computer Use on ${device}`;
    default:
      return `${deviceThingWords(value)} on ${device}`;
  }
}

/** The limits on its tools, as they follow what they are about. */
export const accessLimitWords = (
  { kind }: AccessStanding["thing"],
  tools: readonly ToolScope[],
  words: EntryWords,
): string =>
  tools
    .map((scope) =>
      (kind === "app" || kind === "screen") && scope.kind === "readOnly"
        ? controlWords.readOnly
        : `, with ${scopeWords(new Sent(scope), words)}`,
    )
    .join("");

/** What a change does, by the comparison that saves it: to the thing itself, and to any other. */
export function accessEffects(change: AccessChange, saved: AccessRuleChange | null) {
  const target = canonicalJson(accessChangeTarget(change));
  const all = (saved?.after ?? []).map((after, index) => {
    // An app may be saved with its identity written another way: it is the same thing.
    const before = { ...saved!.before[index]!, thing: after.thing };
    const differs = canonicalJson(before) !== canonicalJson(after);
    return { before, after, differs, own: canonicalJson(after.thing) === target };
  });
  return {
    own: all.find(({ own }) => own)?.after,
    changes: all.filter(({ differs }) => differs),
    /** What is beside the thing itself and stays as it is. */
    kept: all.filter(({ differs, own }) => !differs && !own).map(({ after }) => after),
  };
}

/**
 * A change of what agents may use: `lines` say what it sets and all that it changes, and `besides`
 * only what it changes beside the one thing that a question asks for.
 */
export async function accessChangeWords(
  change: Sent<AccessChange>,
  /** What it does; null for one that can't be saved. */
  saved: AccessRuleChange | null,
  card: CardWords,
): Promise<{ readonly lines: string[]; readonly besides: string[] }> {
  if (!saved) card.showAll();
  const sets = await card.entry(change, (words) => ruleLines(change, words));
  const { folders, rule, tools }: Settings = change.value;
  const itself: string[] = [];
  const others: string[] = [];
  const { changes, kept, own: then } = accessEffects(change.value, saved);
  const warnings = new Set<string>();
  for (const { after, before, own } of changes) {
    if (after.decision === "allow") {
      const warning = controlWarning(after.thing, after.tools);
      if (warning && (before.decision !== "allow" || !controlWarning(before.thing, before.tools)))
        warnings.add(warning);
    }
    if (own && rule) {
      // Of the thing itself, only what those lines don't say, such as a limit it had and keeps.
      const set = standing(after.thing, rule, ...(tools ? [tools] : []));
      const said = after.folders ? { ...set, folders: folders ?? [] } : set;
      if (canonicalJson(said) === canonicalJson(after)) continue;
    }
    const now = new Sent(after);
    (own ? itself : others).push(
      `• ${capital(await card.entry(now, (words) => standingWords(before, after, words)))}`,
    );
  }
  // That a plugin may be used says nothing of an account or a computer of it with less by itself.
  const { value } = change;
  const whole = value.kind === "plugin" && value.source.kind === "plugin" && rule !== undefined;
  const still = async (decision: AccessStanding["decision"], words: string) => {
    const less = kept.filter((one) => one.decision === decision && then?.decision !== decision);
    if (!whole || then?.decision === "refuse" || !less.length) return [];
    const names = less.map(({ thing }) =>
      accessSubjectWords(new Sent(thing as AccessTarget), card.aside()),
    );
    return [line(`${list(await Promise.all(names))} would still ${words}`)];
  };
  const less = [
    ...(await still("refuse", "not be allowed")),
    ...(await still("ask", "be allowed only after asking you")),
  ];
  const changing = (changes: readonly string[]) => [
    ...warnings,
    ...less,
    ...card.laterLine(),
    ...(changes.length ? ["This would change too", ...changes] : []),
  ];
  return { lines: [...sets, ...changing([...itself, ...others])], besides: changing(others) };
}

type Share = NonNullable<AccessStanding["folders"]>[number];
/** What any kind of change can set. */
interface Settings {
  readonly access?: "allow" | "ask" | "none";
  readonly reset?: true | undefined;
  readonly rule?: AccessStanding["decision"] | null | undefined;
  readonly tools?: ToolScope | undefined;
  readonly folders?: Share[] | undefined;
  readonly runTasks?: boolean | undefined;
}

const folderWords = (folder: Sent<Share>, words: EntryWords) => {
  words.say(folder.at("mode"));
  return `${words.quoted(folder.at("path"))} (${folder.value.mode === "read" ? "read only" : "read and change"})`;
};

/** What a change sets, a line for each. */
async function ruleLines(change: Sent<AccessChange>, words: EntryWords): Promise<string[]> {
  const what = await accessSubjectWords(change as Sent<AccessTarget>, words);
  const sent = change as Sent<Settings>;
  const [folders, tools] = [sent.at("folders"), sent.at("tools")];
  for (const key of ["access", "reset", "rule", "folders", "runTasks"] as const)
    words.say(sent.at(key));
  const { access, reset, rule = access, runTasks } = sent.value;
  const { kind } = change.value;
  const names: Readonly<Record<string, string>> =
    accessNames[kind === "device" || kind === "apps" || kind === "files" ? kind : "rule"];
  const lines = [
    ...(rule === undefined
      ? []
      : [
          rule === null
            ? `${what} would have no setting of its own`
            : `${what} would be set to ${names[rule]}`,
        ]),
    ...(reset ? [`everything you chose for single things on ${what} is cleared`] : []),
    ...(tools.value
      ? [`of ${what}, agents could use ${scopeWords(tools as Sent<ToolScope>, words)}`]
      : []),
    ...(folders.value
      ? [
          folders.value.length
            ? `its folders would be ${list(each(folders).map((folder) => folderWords(folder, words)))}`
            : "no folder would be picked",
        ]
      : []),
    ...(runTasks === undefined ? [] : [`tasks would be set ${runTasks ? "" : "not "}to run there`]),
  ];
  return (lines.length ? lines : [`nothing would change for ${what}`]).map(line);
}

/** "“Mailboxes” with the account “Work” would be allowed without asking" */
async function standingWords(
  before: AccessStanding,
  { decision, folders = [], thing, tools }: AccessStanding,
  words: EntryWords,
): Promise<string> {
  const what =
    thing.kind === "tasks" || thing.kind === "browser"
      ? `${thing.kind === "tasks" ? "running tasks" : "Opensteer’s browser"} on ${await words.device(new Sent(thing.deviceId))}`
      : await accessSubjectWords(new Sent(thing), words);
  const picked = each(new Sent(folders)).map((folder) => folderWords(folder, words));
  const may = {
    allow: "be allowed without asking",
    ask: "be allowed only after asking you",
    selected: `be limited to ${thing.kind === "files" ? list(picked) || "folders, and none is picked" : "the apps you picked"}`,
    refuse: "not be allowed",
  }[decision];
  const freed = !tools.length && before.tools.length > 0 && decision !== "refuse";
  return `${what} would ${may}${accessLimitWords(thing, freed ? [allTools] : tools, words)}`;
}

function scopeWords(scope: Sent<ToolScope>, words: EntryWords): string {
  const { value } = scope;
  words.say(scope.at("kind"));
  if (value.kind === "all") return words.card.later("all its tools", "tools");
  if (value.kind === "readOnly") return "only its read-only tools";
  const names = (scope as Sent<typeof value>).at("names");
  words.say(names);
  return names.value.length
    ? toolLimitWords.selected + list(each(names).map((name) => words.quoted(name)))
    : toolLimitWords.none;
}

type DeviceTarget = Exclude<AccessTarget, { readonly kind: "plugin" | "device" | "app" }>;

/** What a request asks to use of a device. A thing without words of its own does not compile. */
export function deviceThingWords(target: DeviceTarget): string {
  switch (target.kind) {
    case "apps":
      return "all apps";
    case "files":
      return "files and commands";
    case "screen":
      return "the screen";
    case "photos":
      return "Photos";
    case "location":
      return "Location";
    case "calendar":
      return "Calendar";
    case "contacts":
      return "Contacts";
    case "reminders":
      return "Reminders";
  }
}
