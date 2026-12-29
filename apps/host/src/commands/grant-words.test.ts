import {
  AgentGrantSchema,
  excludedBrowsers,
  readOnlyTools,
  createId,
  DesktopAppIdentitySchema,
  deviceThingKey,
  scopedPluginGrant,
  type AgentGrant,
  type DeviceId,
  type ThreadAccessMode,
  type ToolScope,
} from "@opensteer/core";
import { standing, type AccessRuleChange, type AccessStanding } from "@opensteer/database";
import { AccessChangeSchema, type AccessChange, type AccessTarget } from "@opensteer/protocol";
import { commandReviewFields, commandReviewRows } from "@opensteer/protocol/command-review";
import { describe, expect, it } from "vitest";
import { CardWords, Sent, type FoundThing, type NamedThing } from "./card-words.js";
import { changedValues } from "./changed-values.test-support.js";
import { accessChangeWords, connectionWords, grantBesideWords } from "./grant-words.js";

const appsWarning =
  "It sees the app and clicks and types there as you. In a browser, that’s every site you’re signed in to.";
const everythingWarning =
  "It sees the app and clicks and types there as you. In a browser, that’s every site you’re signed in to. On a phone, it sees the whole screen and taps as you, in every app.";
const mac = createId("device");
const phone = createId("device");
const desktop = createId("device");
const work = createId("browserProfile");
const gone = createId("device");
const twin = createId("device");
const grant = (resources: readonly object[], fields: object = {}): AgentGrant =>
  AgentGrantSchema.parse({ scope: "selected", tasks: false, resources, ...fields });
const nothing = grant([]);
const windowsApp = {
  platform: "windows",
  kind: "packaged",
  appUserModelId: "Vendor.App!Main",
  packageFamily: null,
  executableIdentity: "C:\\App\\app.exe",
  publisherIdentity: "CN=Vendor",
  displayName: "App",
};
const appEntry = (identity: object) => {
  const app = DesktopAppIdentitySchema.parse(identity);
  return { kind: "device-thing", deviceId: mac, thing: deviceThingKey(app), app };
};
const plugin = (terms: object, deviceId?: string, pluginId = "app_mail") => ({
  kind: "plugin",
  target: { kind: "installed", pluginId, ...(deviceId ? { deviceId } : {}) },
  ...terms,
});
const tells = (name: string, terms: object = {}): FoundThing => ({
  name,
  plain: true,
  tells: true,
  ...terms,
});
/** What the Home can name. Of two with one name, that does not tell which one it is. */
const names: Partial<Record<string, FoundThing>> = {
  [mac]: tells("“Studio Mac”"),
  [phone]: tells("“iPhone”", { platform: "ios" }),
  [desktop]: tells("“Mac”", { platform: "macos" }),
  [work]: tells("“Work”"),
  [twin]: tells("“MacBook”", {
    tells: false,
    since: { did: "added", at: "2026-12-23T03:29:00.000Z" },
  }),
  app_mail: tells("“Mailboxes”", { takesAccounts: true }),
  app_copy: tells("“Mailboxes” (not from the catalog)", { takesAccounts: true }),
  app_calendar: tells("“Calendar”", { takesAccounts: false }),
  mcn_research: tells("“Research”"),
  acc_home: tells("“Personal”"),
  acc_school: tells("“School”"),
  acc_work: tells("“Work”"),
};
const card = () => new CardWords(async ({ id }: NamedThing) => names[id ?? ""] ?? null);

const connection = async (
  who: string,
  sent: { readonly grant: AgentGrant; readonly accessMode?: ThreadAccessMode },
  before: AgentGrant | undefined,
  freedFrom: string | null = null,
  stored = before,
) => {
  const words = card();
  const root = new Sent(sent, "");
  const { gives, lines } = await connectionWords(
    who,
    {
      grant: root.at("grant"),
      accessMode: sent.accessMode && (root.at("accessMode") as Sent<ThreadAccessMode>),
    },
    {
      before: before && { grant: before, accessMode: "auto" },
      after: { grant: sent.grant },
      freedFrom,
      stored,
    },
    words,
  );
  const rows = commandReviewRows(sent, [], words.paths(sent));
  return { gives, lines, later: words.laterLine(), rows };
};
/**
 * A change of a grant whose every value is said, so the card shows no data beside its words. The
 * line about what is added later is there for just the words that need it.
 */
const change = async (before: AgentGrant, after: AgentGrant, accessMode?: ThreadAccessMode) => {
  const { later, rows, ...words } = await connection(
    "connected agent",
    { grant: after, ...(accessMode ? { accessMode } : {}) },
    before,
  );
  expect(rows).toEqual([]);
  expect(named(later), JSON.stringify([words, later])).toEqual(open(words));
  return words;
};
const growing = {
  "all tools": /: all tools\.?$/u,
  "can only read": /: can only read\.?$/u,
  all: /need no account: all\.?$/u,
  "only to read": /need no account: only to read\.?$/u,
  "every app": /every app you allow/iu,
  "every account": /every account: /iu,
  everything: /everything (?:on|you)/iu,
} as const;
/** The words of a card that take in what is added later, but for what it would lose. */
const open = ({ gives, lines }: { gives: string | null; lines: readonly string[] }) => {
  let lost = false;
  const stays = [gives ?? "", ...lines].filter((line) => {
    if (!/^[•–] /u.test(line)) lost = line.startsWith("It would lose");
    return !lost;
  });
  const found = Object.entries(growing).flatMap(([phrase, use]) =>
    stays.some((line) => use.test(line)) ? [phrase] : [],
  );
  return found
    .filter((phrase) => phrase !== "all" || !found.includes("all tools"))
    .filter((phrase) => phrase !== "only to read" || !found.includes("can only read"))
    .sort();
};
const named = (later: readonly string[]) =>
  later
    .join(" ")
    .replace(/If a later version.*/u, "")
    .match(/(?<=“)[^”]+/gu)
    ?.map((phrase) => `${phrase[0]!.toLowerCase()}${phrase.slice(1)}`)
    .sort() ?? [];

/** What a card names: a thing, or a plugin with a line for each of its accounts. */
type Entry = string | { readonly of: string; readonly each: readonly string[] };
const capital = (text: string) => `${text[0]!.toUpperCase()}${text.slice(1)}`;
/** One thing is a sentence; several are a heading, and a line for each. */
const written = (lead: string, entries: readonly Entry[]) => {
  const [only] = entries;
  if (entries.length === 1 && typeof only === "string") return [`${lead} ${only}.`];
  return entries.length
    ? [
        lead,
        ...entries.flatMap((entry) =>
          typeof entry === "string"
            ? [`• ${capital(entry)}`]
            : [`• ${entry.of}`, ...entry.each.map((one) => `– ${capital(one)}`)],
        ),
      ]
    : [];
};
/** A whole card: what it could also use, how it works, what it would lose, and what it keeps. */
const said = (
  given: readonly Entry[],
  kept: readonly Entry[],
  lost: readonly Entry[] = [],
  how: readonly string[] = [],
) => {
  const [first, ...rest] = written("It could also use", given);
  return {
    gives: first ?? null,
    lines: [
      ...rest,
      ...how,
      ...written("It would lose", lost),
      ...written("It keeps", kept),
      given.length || kept.length ? "It keeps nothing else." : "It keeps nothing.",
    ],
  };
};
const everything = "everything on “Studio Mac”, except browsers made for other agents";
const files = "files and commands on “Studio Mac”";
const all = { access: "read-write" };
const account = (accountId: string, terms: object = all) => ({ accountId, ...terms });

describe("a card as a person reads it", () => {
  const text = async (...asked: Parameters<typeof connection>) => {
    const { gives, later, lines, rows } = await connection(...asked);
    expect(rows).toEqual([]);
    return [...(gives === null ? [] : [gives]), ...lines, ...later].join("\n");
  };

  it("gives and takes", async () => {
    expect(
      await text(
        "connected agent",
        {
          grant: grant(
            [
              { kind: "device-apps", deviceId: mac },
              plugin({
                ...all,
                accounts: [account("acc_home"), account("acc_work", { access: "read" })],
              }),
            ],
            { files: [mac] },
          ),
          accessMode: "full-access",
        },
        grant([plugin({ ...all, accounts: [account("acc_work")] })], { tasks: true }),
      ),
    ).toBe(
      `It could also use
• Files and commands on “Studio Mac”
• Every app you allow on “Studio Mac”
• “Mailboxes”, account “Personal”: all tools
From now on it makes changes without asking you.
${appsWarning}
It would lose
• Your tasks, including files and commands on the main computer
• “Mailboxes”, account “Work”: it can only read from now on
It keeps
• “Mailboxes”
– “Work”: can only read
– Tools that need no account: all
It keeps nothing else.
“Every app”, “all tools” and “can only read” include ones added later.`,
    );
  });

  it("gives one thing", async () => {
    expect(
      await text(
        "connected agent",
        { grant: grant([plugin(all, undefined, "app_calendar")]) },
        grant([]),
      ),
    ).toBe(
      `It could also use “Calendar”: all tools.
It keeps nothing else.
“All tools” includes tools added later. If a later version of “Calendar” takes accounts, they are included too.`,
    );
  });

  it("gives a plugin with accounts that differ", async () => {
    expect(
      await text(
        "connected agent",
        {
          grant: grant([
            plugin({
              ...all,
              accounts: [
                account("acc_home"),
                account("acc_school", { access: "read" }),
                account("acc_work", { ...all, tools: ["list_mail", "read_mail"] }),
              ],
            }),
          ]),
        },
        grant([]),
      ),
    ).toBe(
      `It could also use
• “Mailboxes”
– “Personal”: all tools
– “School”: can only read
– “Work”: only the tools “list_mail” and “read_mail”
– Tools that need no account: all
It keeps nothing else.
“All tools” and “can only read” include tools added later.`,
    );
  });

  it("only takes away", async () => {
    expect(
      await text(
        "connected agent",
        { grant: grant([{ kind: "device-apps", deviceId: mac }]), accessMode: "approval-required" },
        grant([{ kind: "device", deviceId: mac }, plugin(all)], { tasks: true }),
      ),
    ).toBe(
      `From now on it asks you before each change.
It would lose
• Your tasks, including files and commands on the main computer
• Everything else on “Studio Mac”
• “Mailboxes”
It keeps every app you allow on “Studio Mac”.
It keeps nothing else.
“Every app” includes apps added later.`,
    );
  });

  it("starts a chat", async () => {
    expect(
      await text(
        "chat",
        { grant: grant([], { tasks: true, files: [mac] }), accessMode: "approval-required" },
        undefined,
      ),
    ).toBe(
      `It could use
• Your tasks, including files and commands on the main computer
• Files and commands on “Studio Mac”
It asks you before each change.
It could use nothing else.`,
    );
  });

  it("gives an app", async () => {
    const app = { displayName: "Notes", bundleId: "com.apple.Notes", teamId: null };
    const thing = deviceThingKey(app);
    expect(
      await text(
        "connected agent",
        { grant: grant([{ kind: "device-thing", deviceId: mac, thing, app, ...all }]) },
        grant([]),
      ),
    ).toBe(
      `It could also use “Notes” (com.apple.Notes, no team ID) on “Studio Mac”.
${appsWarning}
It keeps nothing else.`,
    );
  });
});

it("says what a list that is left out gives, which is on no line of the card", async () => {
  const limited = plugin({
    ...all,
    tools: ["read_mail"],
    accounts: [account("acc_home", { ...all, tools: ["read_mail"] })],
  });
  expect(await change(grant([limited]), grant([plugin(all)]))).toEqual(
    said(["“Mailboxes”, every account: all tools"], []),
  );
  // Its accounts still named, only their tools left out.
  expect(
    await change(grant([limited]), grant([plugin({ ...all, accounts: [account("acc_home")] })])),
  ).toEqual(
    said(
      [
        {
          of: "“Mailboxes”",
          each: ["“Personal”: all tools", "tools that need no account: all"],
        },
      ],
      [],
    ),
  );
  const kept = {
    of: "“Mailboxes”",
    each: ["“Personal”: only the tool “read_mail”", "tools that need no account: only “read_mail”"],
  };
  expect(await change(grant([limited], { files: [mac] }), grant([limited]))).toEqual(
    said([], [kept], [files]),
  );
  expect(await change(grant([limited]), grant([limited], { files: [mac], tasks: true }))).toEqual(
    said(["your tasks, including files and commands on the main computer", files], [kept]),
  );
});

it("says a plugin's own tools beside an account that is limited to fewer", async () => {
  // The agent runs the second one without that account.
  const limited = (tools?: readonly string[]) =>
    grant([
      plugin({
        ...all,
        ...(tools ? { tools } : {}),
        accounts: [account("acc_work", { ...all, tools: ["named.read"] })],
      }),
    ]);
  const one = "“Work”: only the tool “named.read”";
  const mail = (alone: string) => [{ of: "“Mailboxes”", each: [one, alone] }];
  expect(await change(grant([]), limited(["named.read", "writeAny"]))).toEqual(
    said(mail("tools that need no account: only “named.read” and “writeAny”"), []),
  );
  expect(await change(grant([]), limited())).toEqual(
    said(mail("tools that need no account: all"), []),
  );
  // The plugin's own terms hold for each of its accounts too.
  const within = plugin({
    access: "read",
    tools: ["read_mail", "list_mail"],
    accounts: [account("acc_home"), account("acc_work", { access: "read", tools: ["read_mail"] })],
  });
  expect(await change(grant([]), grant([within]))).toEqual(
    said(
      [
        {
          of: "“Mailboxes”",
          each: [
            "“Personal”: can only read, with the tools “list_mail” and “read_mail”",
            "“Work”: can only read, with the tool “read_mail”",
            "tools that need no account: only to read, with the tools “list_mail” and “read_mail”",
          ],
        },
      ],
      [],
    ),
  );
  // Two grants can have no accounts in common. An edit cannot send that empty list.
  const held: AgentGrant = {
    scope: "selected",
    tasks: false,
    resources: [scopedPluginGrant({ kind: "installed", pluginId: "app_mail" }, "read", [])],
  };
  expect(await change(grant([]), held)).toEqual(
    said(["“Mailboxes”, no account: can only read"], []),
  );
});

it("keeps the accounts of one plugin under its name, and apart from another one it can't name", async () => {
  const two = [account("acc_home"), account("acc_work", { access: "read" })];
  const grant = AgentGrantSchema.parse({
    scope: "selected",
    tasks: false,
    resources: [
      plugin({ ...all, accounts: two }, undefined, "app_gone1"),
      plugin({ ...all, accounts: two }, undefined, "app_gone2"),
    ],
  });
  const { gives, lines, rows } = await connection("connected agent", { grant }, nothing);
  const each = [
    "• A plugin (shown below)",
    "– “Personal”: all tools",
    "– “Work”: can only read",
    "– Tools that need no account: all",
  ];
  expect([gives, ...lines]).toEqual([
    "It could also use",
    ...each,
    ...each,
    "It keeps nothing else.",
  ]);
  // Which of them an account is of can't be said, so both stand whole as data.
  expect(rows.map(({ path }) => path)).toEqual(
    commandReviewFields({ grant }).flatMap(({ path }) =>
      path === "/grant" || path.startsWith("/grant/resources") ? [path] : [],
    ),
  );
});

it("says every thing that is sent, also what another one of them covers", async () => {
  const device = { kind: "device", deviceId: mac };
  expect(
    await change(
      grant([]),
      grant(
        [
          device,
          { kind: "device-apps", deviceId: mac },
          { kind: "guest-browser", deviceId: mac },
          plugin({ access: "read" }, mac),
        ],
        { files: [mac] },
      ),
    ),
  ).toEqual(
    said(
      [
        files,
        "every app you allow on “Studio Mac”",
        `${everything}. It can use and copy every sign-in in browsers you share on this computer, now and later.`,
        "Opensteer’s browser on “Studio Mac”",
        "“Mailboxes” on “Studio Mac”: can only read",
      ],
      [],
      [],
      [everythingWarning],
    ),
  );
  // Stored anew, though the device it holds whole already gave it.
  expect(await change(grant([device]), grant([device], { files: [mac] }))).toEqual(
    said([], [files, everything]),
  );
});

it("names a dedicated browser as new access when leaving Everything", async () => {
  const grantNow = { scope: "everything", [excludedBrowsers]: new Set([work]) } as const;
  const named = grant([{ kind: "browser-profile", profileId: work }]);
  const review = await connection("connected agent", { grant: named }, grantNow, null, {
    scope: "everything",
  });
  expect(review.gives).toBe("It could also use the browser profile “Work”.");
});

it("says that a plugin would outlast its agent, with or without more", async () => {
  const freed =
    "This plugin would keep its access after you disconnect “Research”, which ends it now.";
  const set = async (before: AgentGrant, after: AgentGrant, freedFrom: string | null) => {
    const { gives, lines } = await connection("plugin", { grant: after }, before, freedFrom);
    return [gives, ...lines];
  };
  const tasks = grant([], { tasks: true });
  const kept = [
    "It keeps your tasks, including files and commands on the main computer.",
    "It keeps nothing else.",
  ];
  expect(await set(tasks, tasks, "mcn_research")).toEqual([freed, ...kept]);
  expect(await set(tasks, tasks, null)).toEqual([null, ...kept]);
  expect(await set(grant([]), tasks, "mcn_research")).toEqual([
    "It could also use your tasks, including files and commands on the main computer.",
    freed,
    "It keeps nothing else.",
  ]);
});

it("says that a plugin keeps only what it was given, also where its agent has less now", async () => {
  const reads = grant([plugin({ access: "read" })]);
  const sent = { grant: grant([plugin(all)]) };
  // It gets no more under that agent, but what it is given is more than it was.
  expect(await connection("plugin", sent, reads)).toMatchObject({
    gives: "It could also use “Mailboxes”, every account: all tools.",
    lines: ["It keeps nothing else."],
  });
  // That is what it was given already, though its agent only reads now.
  expect(await connection("plugin", sent, reads, null, sent.grant)).toMatchObject({
    gives: null,
    lines: ["It keeps “Mailboxes”, every account: all tools.", "It keeps nothing else."],
  });
});

it("warns when giving a browser profile and leaves out that warning when taking it away", async () => {
  const profile = grant([{ kind: "browser-profile", profileId: work }]);
  const warning = "It can use and copy every sign-in in this browser.";
  expect((await change(nothing, profile)).lines).toContain(warning);
  const mixed = grant([{ kind: "browser-profile", profileId: work }, plugin(all)]);
  expect((await change(nothing, mixed)).lines).toContain(
    `• The browser profile “Work”. ${warning}`,
  );
  expect((await change(profile, nothing)).lines).not.toContain(warning);
  expect((await change(profile, profile)).lines).not.toContain(warning);
});

it("says all of a first connection, and how it works", async () => {
  const how = "It makes changes without asking you.";
  const first = (grant: AgentGrant) =>
    connection("plugin", { grant, accessMode: "full-access" }, undefined);
  expect(await first(grant([], { tasks: true }))).toMatchObject({
    gives: "It could use your tasks, including files and commands on the main computer.",
    lines: [how, "It could use nothing else."],
    rows: [],
  });
  expect(await first(grant([]))).toMatchObject({
    gives: null,
    lines: [how, "It could use nothing."],
    rows: [],
  });
  expect(await first({ scope: "everything" })).toEqual({
    gives: "It could use everything you allow, except browsers made for other agents.",
    lines: [
      "It can use and copy every sign-in in browsers you share, now and later.",
      everythingWarning,
      how,
    ],
    later: ["“Everything” includes things added later."],
    rows: [],
  });
  // An entry without a tool gives nothing, and is said all the same.
  expect(await first(grant([plugin({ ...all, tools: [] })]))).toMatchObject({
    gives: "It could use “Mailboxes”, every account: no tools.",
  });
});

it("says what goes and what stays of what it holds now", async () => {
  const device = { kind: "device", deviceId: mac };
  const before = grant([device, plugin(all)], { tasks: true });
  const after = grant([
    { kind: "device-apps", deviceId: mac },
    plugin({ access: "read", accounts: [account("acc_home", { access: "read" })] }),
  ]);
  const kept = [
    "every app you allow on “Studio Mac”",
    {
      of: "“Mailboxes”",
      each: ["“Personal”: can only read", "tools that need no account: only to read"],
    },
  ];
  expect(await change(before, after, "approval-required")).toEqual(
    said(
      [],
      kept,
      [
        "your tasks, including files and commands on the main computer",
        "everything else on “Studio Mac”",
        {
          of: "“Mailboxes”",
          each: [
            "“Personal”: it can only read from now on",
            "every account but “Personal”: all of it",
            "tools that need no account: it can only read from now on",
          ],
        },
      ],
      ["From now on it asks you before each change."],
    ),
  );
  expect(await change({ scope: "everything" }, after)).toEqual(
    said([], kept, ["everything else you allow"]),
  );
  expect(await change(before, before)).toEqual(
    said(
      [],
      [
        "your tasks, including files and commands on the main computer",
        everything,
        "“Mailboxes”, every account: all tools",
      ],
    ),
  );
  // What was held back on a device comes with the rest of it.
  const less = grant([device, plugin({ access: "read" }, mac)]);
  expect(await change(less, grant([device]))).toEqual(
    said(["“Mailboxes” on “Studio Mac”: all tools"], [everything]),
  );
  expect(await change(grant([device]), less)).toEqual(
    said(
      [],
      [everything, "“Mailboxes” on “Studio Mac”: can only read"],
      ["“Mailboxes” on “Studio Mac”: it can only read from now on"],
    ),
  );
});

it("compares each account by itself, and says once what one that changes both ways would have", async () => {
  const mail = (accounts: readonly object[]) => grant([plugin({ ...all, accounts })]);
  expect(
    await change(
      mail([account("acc_work")]),
      mail([account("acc_home"), account("acc_work", { access: "read" })]),
    ),
  ).toEqual(
    said(
      ["“Mailboxes”, account “Personal”: all tools"],
      [
        {
          of: "“Mailboxes”",
          each: ["“Work”: can only read", "tools that need no account: all"],
        },
      ],
      ["“Mailboxes”, account “Work”: it can only read from now on"],
    ),
  );
  const tools = (...tools: string[]) => mail([account("acc_work", { ...all, tools })]);
  expect(await change(tools("list_mail", "send_mail"), tools("list_mail", "read_mail"))).toEqual(
    said(
      ["“Mailboxes”, account “Work”: only the tools “list_mail” and “read_mail”"],
      ["“Mailboxes”, tools that need no account: all"],
      ["“Mailboxes”, account “Work”: the tool “send_mail”"],
    ),
  );
});

it("says how it works on a line of its own, and as the sentence where that is all there is", async () => {
  const some = grant([plugin({ access: "read" })]);
  const how = "From now on it makes changes without asking you.";
  const kept = ["It keeps “Mailboxes”, every account: can only read.", "It keeps nothing else."];
  expect(await change(some, { scope: "everything" }, "full-access")).toEqual({
    gives: "It could also use everything you allow, except browsers made for other agents.",
    lines: [
      "It can use and copy every sign-in in browsers you share, now and later.",
      how,
      everythingWarning,
    ],
  });
  expect(await change(some, some, "full-access")).toEqual({ gives: how, lines: kept });
  expect(await change(some, some, "auto")).toEqual({
    gives: null,
    lines: [
      "It still asks before direct changes, and approves routine actions in its tasks.",
      ...kept,
    ],
  });
  expect(await change({ scope: "everything" }, { scope: "everything" })).toEqual({
    gives: null,
    lines: ["It keeps everything you allow, except browsers made for other agents."],
  });
  for (const [accessMode, wording] of [
    ["approval-required", "It asks you before each change."],
    ["auto-accept-edits", "It edits files without asking, and asks before other changes."],
    ["auto", "It asks before direct changes, and approves routine actions in its tasks."],
    ["full-access", "It makes changes without asking you."],
  ] as const)
    for (const who of ["chat", "plugin"]) {
      const { gives, lines } = await connection(
        who,
        { grant: grant([], { tasks: true, files: [mac] }), accessMode },
        undefined,
      );
      expect([gives, ...lines]).toEqual([
        ...written("It could use", [
          "your tasks, including files and commands on the main computer",
          files,
        ]),
        wording,
        "It could use nothing else.",
      ]);
    }
});

it("stays within the card's part: what is too long for the sentence has a line", async () => {
  const tools = Array.from({ length: 100 }, (_, index) => `read_mail_${index + 100}`);
  const { gives, lines } = await change(grant([]), grant([plugin({ access: "read", tools })]));
  expect(gives).toBe("It could also use");
  expect(lines).toHaveLength(2);
  expect(lines[0]).toMatch(/^• “Mailboxes”, every account: can only read, with the tools /u);
  for (const tool of tools) expect(lines[0]).toContain(`“${tool}”`);
});

it("names a Mac app with what tells it from another, and shows that of any other app", async () => {
  const slack = { displayName: "Slack", bundleId: "com.tinyspeck.slackmacgap" };
  expect(
    await change(
      grant([]),
      grant([
        { ...appEntry({ ...slack, teamId: "BQR82RBBHL" }), access: "read" },
        { ...appEntry({ ...slack, displayName: "Slack 2", teamId: null }), ...all },
      ]),
    ),
  ).toEqual(
    said(
      [
        "“Slack” (com.tinyspeck.slackmacgap, team BQR82RBBHL) on “Studio Mac”: it can only look",
        "“Slack 2” (com.tinyspeck.slackmacgap, no team ID) on “Studio Mac”",
      ],
      [],
      [],
      [appsWarning],
    ),
  );
  const { gives, rows } = await connection(
    "connected agent",
    { grant: grant([{ ...appEntry(windowsApp), ...all }]) },
    grant([]),
  );
  expect(gives).toBe("It could also use the Windows app “App” on “Studio Mac”.");
  // Two such apps can have one name, so how much it could do with this one is beside its identity.
  expect(
    rows.flatMap(({ path, value }) => (value === null ? [] : [path.split("/").at(-1)])).sort(),
  ).toEqual(["kind", "deviceId", "thing", "access", ...Object.keys(windowsApp)].sort());
});

it("shows an entry whole where one value in it can't be said, or has no words", async () => {
  const shown = async (sent: AgentGrant) =>
    (await connection("connected agent", { grant: sent }, nothing)).rows.flatMap(
      ({ path, value }) => (value === null ? [] : [path]),
    );
  /** All that is in one thing of a grant. */
  const whole = (sent: AgentGrant, index = 0) =>
    commandReviewFields({ grant: sent }).flatMap(({ path, value }) =>
      value !== null && path.startsWith(`/grant/resources/${index}/`) ? [path] : [],
    );
  const read = { access: "read" };
  const mail = (accountId: string) =>
    grant([plugin({ ...read, accounts: [account(accountId, read)] }), plugin(read, mac)]);
  expect(await shown(mail("acc_home"))).toEqual([]);
  // The other thing is still in words: the one on the Mac, which is sorted before it.
  expect(await shown(mail("acc_gone"))).toEqual(whole(mail("acc_gone"), 1));
  expect(await shown(grant([], { files: [gone, mac] }))).toHaveLength(1);
  // A tool's name that does not read as what it is.
  const odd = grant([
    plugin({ ...read, tools: ["read_mail", "read❞). It takes away. (❝Gma\u0456l"] }),
  ]);
  expect(await shown(odd)).toEqual(whole(odd));
  const newer = {
    scope: "selected",
    tasks: false,
    resources: [{ ...plugin(read), until: "tomorrow" }],
  } as unknown as AgentGrant;
  expect(await shown(newer)).toEqual(whole(newer));
});

it("never lets two things without a clear name change places unseen", async () => {
  const read = { access: "read" };
  // The agent chooses what an app is called.
  const named = (executableIdentity: string) =>
    appEntry({ ...windowsApp, kind: "desktop", executableIdentity });
  const pairs: ((one: object, other: object) => AgentGrant)[] = [
    (one, other) => grant([plugin(one, gone), plugin(other, twin)]),
    (one, other) =>
      grant([
        plugin({
          ...all,
          accounts: [account("acc_gone1", one), account("acc_gone2", other)],
        }),
      ]),
    (one, other) =>
      grant([
        { ...named("viewer.exe"), ...one },
        { ...named("cmd.exe"), ...other },
      ]),
    (one, other) =>
      grant([
        plugin({
          ...all,
          accounts: [
            account("acc_home", { ...one, tools: ["re\u0430d"] }),
            account("acc_work", { ...other, tools: ["\u0455end"] }),
          ],
        }),
      ]),
  ];
  for (const pair of pairs) {
    const asked = (sent: AgentGrant) => connection("connected agent", { grant: sent }, nothing);
    const [card, swapped] = [await asked(pair(all, read)), await asked(pair(read, all))];
    expect(card).not.toEqual(swapped);
    // How much each may do stands in one entry with what tells it apart.
    for (const { rows } of [card, swapped])
      expect(rows.filter(({ path }) => path.endsWith("/access")).length).toBeGreaterThan(1);
  }
  const folders = (one: string, other: string) =>
    AccessChangeSchema.parse({
      kind: "files",
      deviceId: mac,
      rule: "selected",
      folders: [
        { path: "/Users/\u0430lex", mode: one },
        { path: "/Users/s\u0430m", mode: other },
      ],
    });
  const card = await rule(folders("read", "read-write"));
  expect(card).not.toEqual(await rule(folders("read-write", "read")));
  expect(card.rows.filter(({ path }) => path.endsWith("/mode"))).toHaveLength(2);
});

it("keeps what a person knows a thing by for beside its ID, where another has its name", async () => {
  const words = card();
  const sent = { grant: grant([], { files: [twin] }) };
  const { gives } = await connectionWords(
    "connected agent",
    { grant: new Sent(sent, "").at("grant") },
    { before: { grant: grant([]), accessMode: "auto" }, after: sent },
    words,
  );
  expect(gives).toBe(
    "It could also use files and commands on “MacBook” (which one is shown below).",
  );
  expect([...words.notes]).toEqual([["/grant/files/0", names[twin]]]);
  expect(commandReviewRows(sent, [], words.paths(sent)).map(({ path }) => path)).toContain(
    "/grant/files/0",
  );
});

it("says a name others have too, and that it is not enough, wherever a thing is named", async () => {
  const things: readonly (readonly [object, string, string])[] = [
    [{ kind: "device", deviceId: twin }, "use everything on “Name” (which", "on a device (shown"],
    [plugin(all), "use “Name” (which", "use a plugin (shown"],
    [
      { kind: "browser-profile", profileId: work },
      "use the browser profile “Name” (which",
      "use a browser profile (shown",
    ],
    [
      plugin({ ...all, accounts: [account("acc_home")] }),
      "– “Name” (which one is shown below): all tools",
      "– An account shown below: all tools",
    ],
  ];
  const named = async (entry: object, terms: object) => {
    const sent = grant([entry]);
    const words = new CardWords(async () => tells("“Name”", terms));
    const { gives, lines } = await connectionWords(
      "connected agent",
      { grant: new Sent({ grant: sent }, "").at("grant") },
      { before: { grant: nothing, accessMode: "auto" }, after: { grant: sent } },
      words,
    );
    // Said or not, a name that does not tell leaves the whole entry as data.
    expect(words.paths({ grant: sent }).filter((path) => /resources\/0/u.test(path))).toEqual([]);
    return [gives, ...lines].join("\n");
  };
  for (const [entry, shared, unread] of things) {
    expect(await named(entry, { tells: false })).toContain(shared);
    // One that does not read as what it is is not said at all.
    const text = await named(entry, { plain: false, tells: false });
    expect(text).toContain(unread);
    expect(text).not.toContain("Name");
  }
});

it("says what it has now beside the words only where these can't", async () => {
  const find = card().find;
  const now = (held: AgentGrant) => grantBesideWords(held, find);
  expect(await now(AgentGrantSchema.parse({ scope: "everything" }))).toBe("");
  expect(await now(nothing)).toBe("");
  expect(await now(grant([plugin({ access: "read" })], { tasks: true, files: [mac] }))).toBe("");
  // Of two with one name it may have either: only its ID says which.
  expect(await now(grant([], { files: [twin, mac] }))).toMatch(
    new RegExp(`^Files\\n  \\d: "${twin}"$`, "u"),
  );
});

type Outcome = readonly [AccessStanding["decision"], ...ToolScope[]];
/** What the store finds, of the thing itself and of any other: before, and after. */
const finds = (
  ...effects: readonly (readonly [AccessStanding["thing"], Outcome, Outcome])[]
): AccessRuleChange => ({
  gives: true,
  before: effects.map(([thing, before]) => standing(thing, ...before)),
  after: effects.map(([thing, , after]) => standing(thing, ...after)),
  revision: "1",
  agents: [],
  compared: "0",
});
const ruled = async (sent: AccessChange, change: AccessRuleChange | null = finds()) => {
  const words = card();
  const command = { change: sent };
  const root = new Sent(command, "");
  const said = await accessChangeWords(root.at("change"), change, words);
  return { ...said, rows: commandReviewRows(command, [], words.paths(command)) };
};
/** The full card. */
const rule = async (...asked: Parameters<typeof ruled>) => {
  const { lines, rows } = await ruled(...asked);
  return { lines, rows };
};

it("explains a device with no known platform and does not repeat control already held", async () => {
  const apps = (deviceId: DeviceId) => grant([{ kind: "device-apps", deviceId }]);
  const whole = (deviceId: DeviceId) => grant([{ kind: "device", deviceId }]);
  expect((await change(nothing, apps(mac))).lines).toContain(appsWarning);
  expect((await change(nothing, whole(mac))).lines).toContain(everythingWarning);
  expect((await change(apps(desktop), whole(desktop))).lines).not.toContain(appsWarning);
  // A plugin that was given it already gets to use it where its new agent holds more.
  const freed = await connection("plugin", { grant: apps(mac) }, nothing, null, apps(mac));
  expect(freed).toMatchObject({ gives: null });
  expect(freed.lines).toContain(appsWarning);
});

it("explains control in the full review and the short question", async () => {
  const screen = { kind: "screen", deviceId: phone } as const;
  const app = { bundleId: "com.apple.Safari", displayName: "Browser", teamId: null };
  const browser = { kind: "app", deviceId: mac, app } as const;
  const apps = { kind: "apps", deviceId: mac } as const;
  const taps = "It sees the whole screen and taps as you, in every app.";
  for (const [target, warning] of [
    [screen, taps],
    [browser, appsWarning],
    [apps, appsWarning],
  ] as const) {
    const sent = { ...target, rule: "allow" } as const;
    const result = await ruled(sent, finds([target, ["ask"], ["allow"]]));
    expect(result.lines).toContain(warning);
    expect(result.besides).toEqual([warning]);
    expect(
      (await ruled(sent, finds([target, ["ask"], ["allow", readOnlyTools]]))).besides,
    ).not.toContain(warning);
  }
  const acting = { kind: "device-thing", thing: "screen", deviceId: phone, access: "read-write" };
  const looking = { ...acting, access: "read" };
  const wholePhone = { kind: "device", deviceId: phone };
  expect((await change(nothing, grant([wholePhone]))).lines).toContain(taps);
  expect((await change(nothing, grant([wholePhone, looking]))).lines).not.toContain(taps);
  expect((await change(nothing, grant([looking]))).lines).not.toContain(taps);
  expect((await change(grant([looking]), grant([acting]))).lines).toContain(taps);
  expect(
    (await change(nothing, grant([{ ...appEntry(app), access: "read-write" }]))).lines,
  ).toContain(appsWarning);
  expect((await change(nothing, grant([{ kind: "device", deviceId: desktop }]))).lines).toContain(
    appsWarning,
  );
  for (const names of [["observe"], ["act"], ["observe", "act"], []]) {
    const tools = { kind: "selected", names } as const;
    const command = await ruled(
      { ...screen, rule: "allow" },
      finds([screen, ["ask"], ["allow", tools]]),
    );
    expect(command.besides.includes(taps)).toBe(names.includes("act"));
    const card = await connection(
      "connected agent",
      { grant: grant([{ ...acting, tools: names }]) },
      nothing,
    );
    expect(card.lines.includes(taps)).toBe(names.includes("act"));
  }
  for (const access of ["read", "read-write"]) {
    const card = await connection(
      "connected agent",
      { grant: grant([{ ...appEntry(windowsApp), access }]) },
      nothing,
    );
    expect(card.lines.includes(appsWarning)).toBe(access === "read-write");
  }
});

it("says a rule in the words it is chosen by", async () => {
  const deviceId = mac;
  const source = { kind: "account", accountId: "acc_work" } as const;
  for (const [sent, lines] of [
    [
      { kind: "device", deviceId, access: "allow", reset: true },
      [
        "“Studio Mac” would be set to Full access.",
        "Everything you chose for single things on “Studio Mac” is cleared.",
      ],
    ],
    [
      { kind: "apps", deviceId, rule: null },
      ["Computer Use on “Studio Mac” would have no setting of its own."],
    ],
    [
      {
        kind: "files",
        deviceId,
        rule: "selected",
        folders: [
          { mode: "read", path: "/Users/alex/Documents" },
          { mode: "read-write", path: "/Users/alex/Desktop" },
        ],
        runTasks: false,
      },
      [
        "Files and commands on “Studio Mac” would be set to Specific folders.",
        "Its folders would be “/Users/alex/Documents” (read only) and “/Users/alex/Desktop” (read and change).",
        "Tasks would be set not to run there.",
      ],
    ],
    [
      { kind: "files", deviceId, rule: "selected", folders: [] },
      [
        "Files and commands on “Studio Mac” would be set to Specific folders.",
        "No folder would be picked.",
      ],
    ],
    [
      { kind: "plugin", pluginId: "app_mail", source, rule: "ask", tools: { kind: "readOnly" } },
      [
        "“Mailboxes” with the account “Work” would be set to Ask first.",
        "Of “Mailboxes” with the account “Work”, agents could use only its read-only tools.",
      ],
    ],
    [
      {
        kind: "plugin",
        pluginId: "app_mail",
        source: { kind: "plugin" },
        tools: { kind: "selected", names: ["read_mail"] },
      },
      ["Of “Mailboxes”, agents could use only these of its tools: “read_mail”."],
    ],
    [
      { kind: "photos", deviceId, rule: "refuse" },
      ["Photos on “Studio Mac” would be set to Don’t allow."],
    ],
  ] as const)
    expect(await rule(AccessChangeSchema.parse(sent))).toEqual({ lines, rows: [] });
});

const ofMail = (accountId: string) =>
  ({ kind: "plugin", pluginId: "app_mail", source: { kind: "account", accountId } }) as const;
const onMac = {
  kind: "plugin",
  pluginId: "app_mail",
  source: { kind: "device", deviceId: mac },
} as const;
const mailItself = { kind: "plugin", pluginId: "app_mail", source: { kind: "plugin" } } as const;
const allowWork = AccessChangeSchema.parse({ ...ofMail("acc_work"), rule: "allow" });

it("says everything else that a change changes, each in the same form", async () => {
  const change = finds(
    [ofMail("acc_work"), ["refuse"], ["allow"]],
    [mailItself, ["refuse"], ["ask"]],
    [ofMail("acc_home"), ["refuse"], ["allow", readOnlyTools]],
    [ofMail("acc_school"), ["refuse"], ["refuse"]],
    [onMac, ["ask", readOnlyTools], ["ask"]],
    [{ kind: "apps", deviceId: twin }, ["refuse"], ["ask"]],
    [{ kind: "apps", deviceId: mac }, ["allow"], ["selected"]],
    [{ kind: "tasks", deviceId: mac }, ["refuse"], ["allow"]],
    [{ kind: "browser", deviceId: mac }, ["allow"], ["refuse"]],
    [{ kind: "screen", deviceId: phone }, ["refuse"], ["allow", readOnlyTools]],
  );
  expect(await rule(allowWork, change)).toEqual({
    lines: [
      "“Mailboxes” with the account “Work” would be set to Allow.",
      "“All its tools” includes tools added later.",
      "This would change too",
      "• “Mailboxes” would be allowed only after asking you",
      "• “Mailboxes” with the account “Personal” would be allowed without asking, with only its read-only tools",
      "• “Mailboxes” on “Studio Mac” would be allowed only after asking you, with all its tools",
      // A name another device has too stands with its ID, as no value of the command shows that.
      `• Computer Use on “MacBook” (${twin}) would be allowed only after asking you`,
      "• Computer Use on “Studio Mac” would be limited to the apps you picked",
      "• Running tasks on “Studio Mac” would be allowed without asking",
      "• Opensteer’s browser on “Studio Mac” would not be allowed",
      "• The screen on “iPhone” would be allowed without asking, only to look at",
    ],
    rows: [],
  });
});

it("says what a change comes to where what it sets does not tell", async () => {
  const set = "“Mailboxes” with the account “Work” would be set to Allow.";
  const list = async (change: AccessChange, found: AccessRuleChange) =>
    (await rule(change, found)).lines;
  // The tools it was limited to stay, so another choice of them is another card.
  expect(
    await list(
      allowWork,
      finds([ofMail("acc_work"), ["ask", readOnlyTools], ["allow", readOnlyTools]]),
    ),
  ).toEqual([
    set,
    "This would change too",
    "• “Mailboxes” with the account “Work” would be allowed without asking, with only its read-only tools",
  ]);
  // On a device that is off nothing changes yet.
  expect(await list(allowWork, finds([ofMail("acc_work"), ["refuse"], ["refuse"]]))).toEqual([set]);
  const follow = AccessChangeSchema.parse({ ...ofMail("acc_work"), rule: null });
  expect(await list(follow, finds([ofMail("acc_work"), ["refuse"], ["allow"]]))).toEqual([
    "“Mailboxes” with the account “Work” would have no setting of its own.",
    "This would change too",
    "• “Mailboxes” with the account “Work” would be allowed without asking",
  ]);
  const files = { kind: "files", deviceId: mac } as const;
  const picked = finds([files, ["ask"], ["selected"]]);
  const folders = [{ mode: "read" as const, path: "/Users/alex/Documents" }];
  expect(
    await list(AccessChangeSchema.parse({ ...files, rule: "selected" }), {
      ...picked,
      after: picked.after.map((one) => ({ ...one, folders })),
    }),
  ).toEqual([
    "Files and commands on “Studio Mac” would be set to Specific folders.",
    "This would change too",
    "• Files and commands on “Studio Mac” would be limited to “/Users/alex/Documents” (read only)",
  ]);
  // Of one that can't be saved, all of it is shown.
  expect((await rule(allowWork, null)).rows.length).toBeGreaterThan(0);
});

it("leaves to a question only what else would change", async () => {
  const tasks = { kind: "tasks", deviceId: mac } as const;
  const files = { kind: "files", deviceId: mac } as const;
  const besides = async (change: object, found: AccessRuleChange) =>
    (await ruled(AccessChangeSchema.parse({ ...change, rule: "allow" }), found)).besides;
  expect(
    await besides(files, finds([files, ["ask"], ["allow"]], [tasks, ["refuse"], ["allow"]])),
  ).toEqual([
    "This would change too",
    "• Running tasks on “Studio Mac” would be allowed without asking",
  ]);
  expect(
    await besides(
      mailItself,
      finds(
        [mailItself, ["ask"], ["allow"]],
        [ofMail("acc_home"), ["ask"], ["allow"]],
        [ofMail("acc_work"), ["ask", readOnlyTools], ["allow", readOnlyTools]],
      ),
    ),
  ).toEqual([
    "This would change too",
    "• “Mailboxes” with the account “Personal” would be allowed without asking",
    "• “Mailboxes” with the account “Work” would be allowed without asking, with only its read-only tools",
  ]);
  // An account that stays off by itself is no part of what is asked for.
  const off = [ofMail("acc_home"), ["refuse"], ["refuse"]] as const;
  expect(
    await besides(
      mailItself,
      finds([mailItself, ["ask"], ["allow"]], off, [ofMail("acc_work"), ["ask"], ["allow"]]),
    ),
  ).toEqual([
    "“Mailboxes” with the account “Personal” would still not be allowed.",
    "This would change too",
    "• “Mailboxes” with the account “Work” would be allowed without asking",
  ]);
  // So is one that keeps asking, where the plugin itself does not any more.
  const asks = [ofMail("acc_school"), ["ask"], ["ask"]] as const;
  const alike = finds([mailItself, ["ask"], ["allow"]], off, asks);
  expect(await besides(mailItself, alike)).toEqual([
    "“Mailboxes” with the account “Personal” would still not be allowed.",
    "“Mailboxes” with the account “School” would still be allowed only after asking you.",
  ]);
  expect(
    await besides(ofMail("acc_work"), finds([ofMail("acc_work"), ["ask"], ["allow"]], off, asks)),
  ).toEqual([]);
  // The question itself says which of its tools that is with.
  expect(
    await besides(
      ofMail("acc_work"),
      finds([ofMail("acc_work"), ["ask", readOnlyTools], ["allow", readOnlyTools]]),
    ),
  ).toEqual([]);
});

it("lists exactly what differs, whatever a change does", async () => {
  // Fixed seed, so that a failure replays. Each outcome is written here apart from the code.
  let seed = 20261223;
  const pick = <T>(of: readonly T[]): T => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return of[(seed >>> 16) % of.length]!;
  };
  const things: readonly (readonly [string, AccessTarget])[] = [
    ["“Mailboxes” with the account “Work”", ofMail("acc_work")],
    ["“Mailboxes” with the account “Personal”", ofMail("acc_home")],
    ["“Mailboxes”", mailItself],
    ["“Mailboxes” on “Studio Mac”", onMac],
    ["Files and commands on “iPhone”", { kind: "files", deviceId: phone }],
  ];
  const outcomes: readonly (readonly [Outcome, string])[] = [
    [["refuse"], "would not be allowed"],
    [["ask"], "would be allowed only after asking you"],
    [["allow"], "would be allowed without asking"],
    [["allow", readOnlyTools], "would be allowed without asking, with only its read-only tools"],
  ];
  for (let round = 0; round < 256; round++) {
    const effects = things.map(
      ([name, thing]) => [name, thing, pick(outcomes), pick(outcomes)] as const,
    );
    const expected = effects.flatMap(([name, thing, [before], [after, text]]) => {
      // That it is set to Allow says all of it, for the thing itself.
      const said = thing === things[0]![1] && after[0] === "allow" && after.length === 1;
      const freed = before.length > 1 && after.length === 1 && after[0] !== "refuse";
      return before === after || said
        ? []
        : [`• ${name} ${text}${freed ? ", with all its tools" : ""}`];
    });
    const { lines } = await rule(
      allowWork,
      finds(...effects.map(([, thing, [before], [after]]) => [thing, before, after] as const)),
    );
    expect(
      lines.filter((text) => text.startsWith("•")),
      `round ${round}`,
    ).toEqual(expected);
  }
});

it("names the target and the chosen rule for every kind of access change", async () => {
  const deviceId = mac;
  const notes = { displayName: "Notes", bundleId: "com.apple.Notes", teamId: null };
  for (const [target, name] of [
    [
      { kind: "app", deviceId, app: notes },
      "“Notes” (com.apple.Notes, no team ID) on “Studio Mac”",
    ],
    [{ kind: "screen", deviceId }, "The screen on “Studio Mac”"],
    [{ kind: "calendar", deviceId }, "Calendar on “Studio Mac”"],
    [{ kind: "photos", deviceId }, "Photos on “Studio Mac”"],
    [{ kind: "location", deviceId }, "Location on “Studio Mac”"],
    [{ kind: "contacts", deviceId }, "Contacts on “Studio Mac”"],
    [{ kind: "reminders", deviceId }, "Reminders on “Studio Mac”"],
    [{ kind: "apps", deviceId }, "Computer Use on “Studio Mac”"],
    [{ kind: "files", deviceId }, "Files and commands on “Studio Mac”"],
    [mailItself, "“Mailboxes”"],
    [onMac, "“Mailboxes” on “Studio Mac”"],
    [ofMail("acc_work"), "“Mailboxes” with the account “Work”"],
  ] as const)
    for (const [chosen, label] of [
      ["ask", "Ask first"],
      ["refuse", "Don’t allow"],
    ] as const)
      expect(await rule(AccessChangeSchema.parse({ ...target, rule: chosen }))).toEqual({
        lines: [`${name} would be set to ${label}.`],
        rows: [],
      });
});

it("says once what is added later, whatever the rule", async () => {
  expect(await rule(AccessChangeSchema.parse({ ...mailItself, tools: { kind: "all" } }))).toEqual({
    lines: [
      "Of “Mailboxes”, agents could use all its tools.",
      "“All its tools” includes tools added later.",
    ],
    rows: [],
  });
});

it("describes generated selections when added to or removed from a connection", async () => {
  // The expected text travels with each choice, independently of the grant comparison.
  const choices: [{ kind: string } & Record<string, unknown>, Entry[], Entry[]?][] = [
    [{ kind: "device", deviceId: mac }, [everything]],
    [{ kind: "device-apps", deviceId: mac }, ["every app you allow on “Studio Mac”"]],
    [{ kind: "guest-browser", deviceId: mac }, ["Opensteer’s browser on “Studio Mac”"]],
    [
      { kind: "device-thing", deviceId: mac, thing: "calendar", access: "read" },
      ["Calendar on “Studio Mac”: can only read"],
      ["Calendar on “Studio Mac”"],
    ],
  ];
  for (const access of ["read", "read-write"]) {
    const [every, one, alone] =
      access === "read"
        ? ["can only read", "can only read, with the tool “list_mail”", "only to read"]
        : ["all tools", "only the tool “list_mail”", "all"];
    const tools = ["list_mail"];
    const accounts = (own: object) => [{ accountId: "acc_work", access, ...own }];
    const lost = ["“Mailboxes”"];
    const both = (work: string) => [
      { of: "“Mailboxes”", each: [`“Work”: ${work}`, `tools that need no account: ${alone}`] },
    ];
    choices.push(
      [plugin({ access }), [`“Mailboxes”, every account: ${every}`], lost],
      [plugin({ access, tools }), [`“Mailboxes”, every account: ${one}`], lost],
      [plugin({ access, accounts: accounts({}) }), both(every!), lost],
      [plugin({ access, accounts: accounts({ tools }) }), both(one!), lost],
    );
  }
  for (const [resource, items, lost = items] of choices)
    for (const tasks of [false, true])
      for (const some of [[], [mac]]) {
        const fields = { tasks, ...(some.length ? { files: some } : {}) };
        const before = grant([], fields);
        const after = grant([resource], fields);
        const kept = [
          ...(tasks ? ["your tasks, including files and commands on the main computer"] : []),
          ...(some.length ? [files] : []),
        ];
        const warnings =
          resource.kind === "device"
            ? [everythingWarning]
            : resource.kind === "device-apps"
              ? [appsWarning]
              : [];
        expect(await change(before, after)).toEqual(said(items, kept, [], warnings));
        expect(await change(after, before)).toEqual(
          said(
            [],
            kept,
            resource.kind === "device" && some.length ? ["everything else on “Studio Mac”"] : lost,
          ),
        );
      }
});

it("shows additions and removals across mixed task, file, browser and account edits", async () => {
  // These four choices are independent. Generate edits from a fixed seed so a failure replays.
  let seed = 20261223;
  const selection = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const [tasks, some, guest, mail] = [1, 2, 4, 8].map((bit) => Boolean((seed >>> 16) & bit));
    const read = { access: "read" };
    const accounts = [account("acc_work", { ...read, tools: ["list_mail"] })];
    return {
      value: grant(
        [
          ...(guest ? [{ kind: "guest-browser", deviceId: mac }] : []),
          ...(mail ? [plugin({ ...read, accounts })] : []),
        ],
        { tasks, ...(some ? { files: [mac] } : {}) },
      ),
      items: new Set([
        ...(tasks ? ["tasks"] : []),
        ...(some ? ["files"] : []),
        ...(guest ? ["guest"] : []),
        ...(mail ? ["mail"] : []),
      ]),
    };
  };
  const entries: Record<string, Entry> = {
    tasks: "your tasks, including files and commands on the main computer",
    files,
    guest: "Opensteer’s browser on “Studio Mac”",
    mail: {
      of: "“Mailboxes”",
      each: [
        "“Work”: can only read, with the tool “list_mail”",
        "tools that need no account: only to read",
      ],
    },
  };
  for (let index = 0; index < 128; index++) {
    const before = selection();
    const after = selection();
    const of = (items: Iterable<string>, keep: (item: string) => boolean) =>
      [...items].filter(keep);
    expect(await change(before.value, after.value), `edit ${index}`).toEqual(
      said(
        of(after.items, (item) => !before.items.has(item)).map((item) => entries[item]!),
        of(after.items, (item) => before.items.has(item)).map((item) => entries[item]!),
        of(before.items, (item) => !after.items.has(item)).map((item) =>
          item === "mail" ? "“Mailboxes”" : entries[item]!,
        ),
      ),
    );
  }
});

describe("every change of a plugin's accounts and tools", () => {
  // Read back from the words alone, against what each account, and none, may do with each tool.
  const tools = { list_mail: true, read_mail: true, drop_mail: false, send_mail: false };
  const names = Object.keys(tools) as (keyof typeof tools)[];
  const accounts = ["Personal", "Work", "any other"];
  const people = [...accounts, "none"];
  type Terms = { access: "read" | "read-write"; tools?: (keyof typeof tools)[] };
  const terms: Terms[] = [
    { access: "read" },
    { access: "read-write" },
    { access: "read", tools: ["read_mail"] },
    { access: "read-write", tools: ["read_mail", "send_mail"] },
    { access: "read-write", tools: ["send_mail"] },
  ];
  const uses = (who: string, { access, tools: only }: Terms) =>
    names
      .filter((name) => (access === "read-write" || tools[name]) && (!only || only.includes(name)))
      .map((name) => `${who}: ${name}`);
  const choices = [
    { value: grant([]), has: new Set<string>() },
    ...terms.map((every) => ({
      value: grant([plugin(every)]),
      has: new Set(people.flatMap((who) => uses(who, every))),
    })),
    ...[undefined, ...terms].flatMap((home) =>
      [undefined, ...terms].flatMap((work) => {
        const rows = [
          ...(home ? [{ accountId: "acc_home", ...home }] : []),
          ...(work ? [{ accountId: "acc_work", ...work }] : []),
        ];
        if (!rows.length) return [];
        const access = rows.some((row) => row.access === "read-write") ? "read-write" : "read";
        return [
          {
            value: grant([plugin({ access: "read-write", accounts: rows })]),
            has: new Set([
              ...(home ? uses("Personal", home) : []),
              ...(work ? uses("Work", work) : []),
              ...uses("none", { access }),
            ]),
          },
        ];
      }),
    ),
  ];
  const quoted = (text: string) => [...text.matchAll(/“([^”]+)”/gu)].map(([, name]) => name!);
  type Row = { who: readonly string[]; can: string | undefined };
  /** One line's words back as whom it is about, and what it can do. */
  const row = (who: string | undefined, can: string | undefined): Row => {
    const of = (who ?? "every account").toLowerCase();
    const alone = of === "tools that need no account";
    const but = of.startsWith("every account but ");
    const named = /^(?:account )?“/u.test(of);
    expect(alone || but || named || of === "every account", who).toBe(true);
    return {
      who: alone
        ? ["none"]
        : named
          ? quoted(who!)
          : but
            ? accounts.filter((name) => !quoted(who!).includes(name))
            : people,
      can,
    };
  };
  /** The entries under a lead, and how many lines they take. */
  const rows = (lead: string, texts: readonly string[]): { rows: Row[]; lines: number } => {
    const at = texts.findIndex(
      (text) =>
        text === lead || (text.startsWith(`${lead} `) && !/ nothing(?: else)?\.$/u.test(text)),
    );
    if (at < 0) return { rows: [], lines: 0 };
    const line = /^“Mailboxes”(?:, ([^:]+))?(?:: (.+))?$/u;
    if (texts[at] !== lead) {
      const [, who, can] = line.exec(texts[at]!.slice(lead.length + 1, -1))!;
      return { rows: [row(who, can)], lines: 1 };
    }
    const after = texts.slice(at + 1).findIndex((text) => !/^[•–] /u.test(text));
    const listed = texts.slice(at + 1, after < 0 ? undefined : at + 1 + after);
    // One plugin: its name, and an entry for each account under it.
    expect(listed[0]).toBe("• “Mailboxes”");
    return {
      rows: listed.slice(1).map((text) => {
        const [, who, can] = /^– ([^:]+)(?:: (.+))?$/u.exec(text)!;
        return row(who, can);
      }),
      lines: listed.length + 1,
    };
  };
  /** The tools an entry says it can use. */
  const usable = (can: string) => {
    const reads = /^(?:can only read|only to read)(?:, with the tools? (.+))?$/u.exec(can);
    const only = /^only (?:the tools? )?(“.+)$/u.exec(can);
    expect(can === "all tools" || can === "all" || reads || only, can).toBeTruthy();
    const list = reads?.[1] ?? only?.[1];
    return names.filter(
      (name) => (!reads || tools[name]) && (!list || quoted(list).includes(name)),
    );
  };
  /** The tools an entry says go: all of them, those that make changes, or those it names. */
  const lost = (can: string | undefined) => {
    if (can === undefined || /^all of (?:it|them)$/u.test(can)) return names;
    const read = /^it can only read from now on(?:, with the tools? (.+))?$/u.exec(can);
    const but = /^every tool but (.+)$/u.exec(can);
    const only = /^the tools? (.+)$/u.exec(can);
    expect(read || but || only, can).toBeTruthy();
    const left = read?.[1] ?? but?.[1];
    return names.filter((name) =>
      only
        ? quoted(only[1]!).includes(name)
        : (read && !tools[name]) || (left !== undefined && !quoted(left).includes(name)),
    );
  };
  const uses_ = (who: readonly string[], tools: readonly string[]) =>
    who.flatMap((name) => tools.map((tool) => `${name}: ${tool}`));
  const without = (one: Iterable<string>, other: ReadonlySet<string>) =>
    [...one].filter((each) => !other.has(each));

  it.each(choices)("says exactly what it gives, takes and keeps: $has", async (before) => {
    for (const after of choices) {
      const words = await change(before.value, after.value);
      const texts = words.gives === null ? words.lines : [words.gives, ...words.lines];
      const edit = JSON.stringify([before.value, after.value, texts]);
      const [given, taken, kept] = ["It could also use", "It would lose", "It keeps"].map((lead) =>
        rows(lead, texts),
      ) as [ReturnType<typeof rows>, ReturnType<typeof rows>, ReturnType<typeof rows>];
      // These are all of it, in this order, with the one line that says there is nothing else.
      expect(texts, edit).toHaveLength(given.lines + taken.lines + kept.lines + 1);
      expect(texts.at(-1), edit).toBe(
        given.lines + kept.lines ? "It keeps nothing else." : "It keeps nothing.",
      );
      const then = [...given.rows, ...kept.rows];
      const has = ({ can, who }: Row) => uses_(who, usable(can!));
      expect([...new Set(then.flatMap(has))].sort(), edit).toEqual([...after.has].sort());
      for (const item of given.rows) expect(without(has(item), before.has), edit).not.toEqual([]);
      expect(without(kept.rows.flatMap(has), before.has), edit).toEqual([]);
      // All that goes is said, and nothing that stays.
      const gone = new Set(taken.rows.flatMap(({ can, who }) => uses_(who, lost(can))));
      expect(without(without(before.has, after.has), gone), edit).toEqual([]);
      expect(
        [...gone].filter((each) => after.has.has(each)),
        edit,
      ).toEqual([]);
      // A tool it names is one that it had.
      const named = taken.rows.filter(({ can }) => can?.startsWith("the tool"));
      const those = named.flatMap(({ can, who }) => uses_(who, lost(can)));
      expect(without(those, before.has), edit).toEqual([]);
    }
  });
});

/** Something of every kind a value can be: things with a name, without one, and each choice. */
const pool: readonly unknown[] = [
  mac,
  phone,
  gone,
  twin,
  work,
  createId("browserProfile"),
  ..."app_mail app_copy app_calendar app_gone acc_home acc_work acc_gone".split(" "),
  ..."read read-write allow ask refuse selected none all readOnly everything".split(" "),
  ..."approval-required auto full-access device device-apps guest-browser apps files BQR82RBBHM".split(
    " ",
  ),
  ..."account plugin screen photos calendar packaged desktop macos windows linux".split(" "),
  ..."read_mail send_mail Gmail Gma\u0456l Gmail” Gmail\u200b".split(" "),
  "x".repeat(200),
  null,
  true,
  false,
];

/** Changing any one value of a command changes its card: the words, or a value it shows. */
async function expectEveryValue<T>(
  command: T,
  parse: (value: unknown) => T | undefined,
  card: (command: T) => Promise<object>,
) {
  const before = JSON.stringify(command);
  const shown = JSON.stringify(await card(command));
  const seen = new Set([before]);
  for (const next of changedValues(command, pool)) {
    const parsed = parse(next);
    const text = JSON.stringify(parsed);
    // One that is no command, or is stored as the same, is no change.
    if (parsed === undefined || seen.has(text)) continue;
    seen.add(text);
    expect(JSON.stringify(await card(parsed)), `${before} → ${text}`).not.toBe(shown);
  }
  expect(seen.size).toBeGreaterThan(1);
}

describe("any single changed value of what a connection is given", () => {
  const app = (identity: object) => {
    const parsed = DesktopAppIdentitySchema.parse(identity);
    return { kind: "device-thing", deviceId: mac, thing: deviceThingKey(parsed), app: parsed };
  };
  const one = { access: "read", tools: ["read_mail"] };
  const entries = [
    { kind: "device", deviceId: mac },
    { kind: "device-apps", deviceId: mac },
    { kind: "guest-browser", deviceId: mac },
    { kind: "browser-profile", profileId: work },
    { kind: "device-thing", deviceId: phone, thing: "calendar", access: "read" },
    { kind: "device-thing", deviceId: phone, thing: "photos", ...all, tools: ["list_photos"] },
    { kind: "device-thing", deviceId: phone, thing: "screen", access: "read" },
    {
      ...app({ displayName: "Slack", bundleId: "com.example.slack", teamId: "BQR82RBBHL" }),
      ...all,
    },
    {
      ...app({
        platform: "windows",
        kind: "packaged",
        appUserModelId: "Vendor.App!Main",
        packageFamily: "Vendor.App",
        executableIdentity: "C:\\App\\app.exe",
        publisherIdentity: null,
        displayName: "App",
      }),
      ...all,
    },
    {
      ...app({
        platform: "linux",
        desktopId: null,
        packageIdentity: "org.example.App",
        executableIdentity: "/usr/bin/app",
        displayName: "App",
      }),
      ...all,
    },
    plugin(all),
    plugin({ access: "read", tools: ["read_mail"] }),
    plugin({ ...all, tools: [] }),
    plugin(all, mac),
    plugin(all, undefined, "app_calendar"),
    plugin({ ...all, accounts: [account("acc_home", all)] }),
    plugin({ ...all, accounts: [account("acc_home", all), account("acc_work", one)] }),
    plugin({ ...all, accounts: [account("acc_work", { ...all, tools: [] })] }),
    plugin({
      ...all,
      tools: ["read_mail", "send_mail"],
      accounts: [account("acc_home", all), account("acc_work", { ...all, tools: ["read_mail"] })],
    }),
    // On one computer, with accounts of its own.
    plugin({ ...all, accounts: [account("acc_work", one)] }, mac),
  ];
  const grants = [
    { scope: "everything" } as const,
    grant([], { tasks: true, files: [mac] }),
    grant([], { files: [] }),
    ...entries.map((entry) => grant([entry])),
    grant(
      entries.filter((entry) => entry.kind !== "plugin"),
      { files: [mac, phone] },
    ),
  ];
  type Command = { grant: AgentGrant; accessMode: ThreadAccessMode };
  const parse = (value: unknown): Command | undefined => {
    const { accessMode, grant } = value as { accessMode?: string; grant?: unknown };
    const parsed = AgentGrantSchema.safeParse(grant);
    return parsed.success && ["approval-required", "auto", "full-access"].includes(accessMode!)
      ? { grant: parsed.data, accessMode: accessMode as ThreadAccessMode }
      : undefined;
  };
  const commands = grants.map((grant): Command => ({ grant, accessMode: "auto" }));
  it.each(commands)("reads differently on its card: $grant", async (command) => {
    // Given anew, given beside something, and as it is held in part already.
    for (const before of [
      undefined,
      grant([{ kind: "device", deviceId: mac }]),
      grant([plugin(all), plugin(all, mac)], { files: [mac] }),
    ])
      await expectEveryValue(command, parse, (sent) => connection("agent", sent, before));
  });
});

describe("any single changed value of a rule", () => {
  const notes = { displayName: "Notes", bundleId: "com.apple.Notes", teamId: null };
  const deviceId = mac;
  const documents = { mode: "read", path: "/Users/alex/Documents" };
  const changes = [
    { kind: "device", deviceId, access: "allow" },
    { kind: "device", deviceId, access: "ask", reset: true },
    { kind: "apps", deviceId, rule: "selected" },
    { kind: "apps", deviceId, rule: null },
    { kind: "files", deviceId, rule: "allow", runTasks: true },
    { kind: "files", deviceId, rule: "selected", folders: [documents] },
    { kind: "files", deviceId, rule: "selected", folders: [] },
    { kind: "files", deviceId, rule: null },
    { kind: "app", deviceId, app: notes, rule: "allow" },
    { kind: "app", deviceId, app: { platform: "macos", ...notes }, rule: null },
    { kind: "app", deviceId, app: windowsApp, rule: "allow" },
    { kind: "photos", deviceId: phone, rule: "allow" },
    { kind: "calendar", deviceId: phone, rule: null, tools: { kind: "readOnly" } },
    { kind: "screen", deviceId: phone, tools: { kind: "selected", names: ["look"] } },
    ...[mailItself, onMac, ofMail("acc_work")].flatMap((target) => [
      { ...target, rule: "allow" },
      { ...target, rule: null },
      { ...target, rule: "ask", tools: { kind: "selected", names: ["read_mail"] } },
      { ...target, tools: { kind: "all" } },
      { ...target, tools: { kind: "selected", names: [] } },
    ]),
  ].map((change) => AccessChangeSchema.parse(change));
  const besides = finds([{ kind: "apps", deviceId: phone }, ["refuse"], ["ask"]]);
  it.each(changes)("reads differently on its card: $kind", async (change) => {
    // Whatever else it does is the same, so only its own words and values can tell.
    for (const found of [finds(), besides])
      await expectEveryValue(
        change,
        (value) => AccessChangeSchema.safeParse(value).data,
        (sent) => rule(sent, found),
      );
  });
});

it("shows every value of a command that says none", () => {
  const command = { grant: grant([plugin({ access: "read" })], { tasks: true }) };
  expect(commandReviewRows(command, [], card().paths(command))).toHaveLength(
    commandReviewFields(command).length,
  );
});
