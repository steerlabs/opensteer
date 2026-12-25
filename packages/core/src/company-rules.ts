import { z } from "zod";
import { canonicalModelReference } from "./model-registry.js";
import {
  CompanyOnlySchema,
  ThreadAccessModeSchema,
  type CompanyOnly,
  type ThreadAccessMode,
} from "./models.js";
import { isBareOrigin, isSecureOrLoopbackOrigin } from "./origins.js";
import { impossibleOnWindows } from "./windows-paths.js";

/** How many files one set of rules may have, `settings.json` among them, and how many secrets. */
const mostEntries = 1_000;
/** An answer has room for millions of names, so nothing asks for all of them. */
function tooMany(texts: object): boolean {
  let count = 0;
  for (const _name in texts) if (++count > mostEntries) return true;
  return false;
}
/** Texts by name. Too many of them pass unread: whoever parses them refuses them. */
const TextsSchema = z.custom<Readonly<Record<string, string>>>(
  (texts) =>
    typeof texts === "object" &&
    texts !== null &&
    !Array.isArray(texts) &&
    (tooMany(texts) || Object.values(texts).every((text) => typeof text === "string")),
);

/** The secrets an answer brings, by the name the rules use. `companySecretsProblem` first. */
export const CompanySecretsSchema = TextsSchema;
export const companySecretsProblem = (secrets: Readonly<Record<string, string>>) =>
  tooMany(secrets) ? `There are more than ${mostEntries} secrets.` : null;

/**
 * What a company says about one person's Opensteer: one versioned set of files, sent by the
 * company's server or put on the computer by its IT. This is the only reader of them, and does no
 * I/O.
 *
 * What is malformed refuses the whole set, in one finished sentence for the person and for IT. A
 * word of a later version is no mistake, and this version may be in use for years: a field it
 * doesn't know is ignored, a limit it doesn't know holds nothing, and an account or plugin it can't
 * read because of one costs only itself (`secret` null, `from` later).
 *
 * Such an entry gives nothing and lifts nothing. No address, model or secret counts, neither of it nor
 * of the entry that was there before. What is here under its key stays the company's as it is
 * (`companyGives`), and a `required` that can't be read is one.
 */
export const CompanyBundleSchema = z.object({
  revision: z.string().min(1).max(128),
  /** Text by path: `settings.json`, `AGENTS.md`, `skills/<name>/…` and `plugins/<key>/…`. */
  files: TextsSchema,
});
export type CompanyBundle = z.infer<typeof CompanyBundleSchema>;

/** What an account, a plugin, a skill or a secret of a company can be called. */
export const companyKeyPattern = /^[a-z0-9][a-z0-9-]{0,39}$/u;

interface CompanyModel {
  readonly contextWindow?: number | undefined;
  readonly maxOutputTokens?: number | undefined;
}
export interface CompanyAccount {
  readonly name: string;
  readonly engine: string;
  /** One of the engine's sources. Whether this computer has them is not known here. */
  readonly source: string;
  readonly baseUrl: string | null;
  /**
   * The name of a secret, never its value. Null: only a later version can read how to sign in to
   * this account, so nothing runs on it here.
   */
  readonly secret: string | null;
  readonly default: boolean;
  /** By the id the provider or gateway answers to. Null: every model the account has; empty: none. */
  readonly models: Readonly<Record<string, CompanyModel>> | null;
  /** The same models as `usable` compares them: by that id, and by the one Opensteer lists. */
  readonly modelIds: ReadonlySet<string> | null;
}
export interface CompanyPlugin {
  /** Null: the plugin's own name. */
  readonly name: string | null;
  readonly required: boolean;
  readonly from:
    | { readonly kind: "files"; readonly files: ReadonlyMap<string, string> }
    /** One of Opensteer's catalog. */
    | { readonly kind: "catalog"; readonly id: string }
    /** A remote MCP server. Its one secret, if any, is `accounts.server.token`: a bearer token. */
    | { readonly kind: "mcp"; readonly url: string }
    /** Only a later version can read it. */
    | { readonly kind: "later" };
  /** For each account the plugin declares, each field and the name of the secret it comes from. */
  readonly accounts: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly privateOrigins: readonly string[];
}
export interface CompanyLimits {
  /** The most freedom an agent may have. */
  readonly access: ThreadAccessMode | null;
  readonly companyOnly: readonly CompanyOnly[];
}
export interface CompanyRules {
  readonly revision: string;
  readonly name: string | null;
  readonly supportUrl: string | null;
  /** AGENTS.md. */
  readonly instructions: string | null;
  /** By name, each file by its path in the skill's folder. */
  readonly skills: ReadonlyMap<string, ReadonlyMap<string, string>>;
  readonly accounts: ReadonlyMap<string, CompanyAccount>;
  readonly plugins: ReadonlyMap<string, CompanyPlugin>;
  readonly limits: CompanyLimits;
  /**
   * What only a later version can apply, or IT misspelled: a word by its name in `settings.json`,
   * files by the folder they are in (`automations/`).
   */
  readonly later: readonly string[];
  /** How long work goes on without a good answer. Null: for good. */
  readonly offlineHours: number | null;
}
export type CompanyParse =
  | { readonly ok: true; readonly rules: CompanyRules }
  | { readonly ok: false; readonly problem: string };

/** Every message below goes on from "In settings.json, <where>", so it starts with a verb. */
const text = (most: number) => z.string().trim().min(1, oneTo(most)).max(most, oneTo(most));
const oneTo = (most: number) => `must be 1 to ${most} characters`;
const keyed = `must be named with lower-case letters, digits and -, at most 40`;
const key = z.string().regex(companyKeyPattern, keyed);

/** An address a request path can be joined to. */
function plainAddress(value: string) {
  const url = URL.parse(value);
  return url && !/[?#\\\s*]/u.test(value) && !url.username && !url.password ? url : null;
}
const address = z
  .string()
  .max(2_048)
  .refine((value) => {
    const url = plainAddress(value);
    return url !== null && isSecureOrLoopbackOrigin(url);
  }, "must be an https address without a user, a query or a fragment");
const origin = z.string().transform((value, context) => {
  const url = plainAddress(value);
  if (url && isBareOrigin(url) && isSecureOrLoopbackOrigin(url)) return url.origin;
  context.addIssue("must be an origin such as https://crm.example.com");
  return z.NEVER;
});

const tokens = "must be a whole number from 1 to 10000000";
const count = z.int(tokens).positive(tokens).max(10_000_000, tokens).optional();
const model = z
  .object({ contextWindow: count, maxOutputTokens: count })
  .refine(
    ({ contextWindow = 0, maxOutputTokens }) =>
      maxOutputTokens === undefined || maxOutputTokens < contextWindow,
    { path: ["maxOutputTokens"], message: "must be below a contextWindow" },
  );
const account = z
  .object({
    name: text(80),
    engine: text(100),
    source: text(100),
    baseUrl: address.optional(),
    secret: key,
    models: z
      .record(z.string().min(1).max(255), model)
      .refine((models) => Object.keys(models).length <= 500, "must have at most 500 entries")
      .optional(),
    default: z.boolean().default(false),
  })
  // The other way round costs only the account (`signInPlan`): a later source may have an address.
  .superRefine(({ source, baseUrl }, context) => {
    if (baseUrl !== undefined || !source.endsWith("-compatible")) return;
    context.addIssue({
      code: "custom",
      path: ["baseUrl"],
      message: `is needed for the source "${source}"`,
    });
  });
const plugin = z
  .object({
    name: text(80).optional(),
    required: z.boolean().default(false),
    catalog: text(100).optional(),
    mcp: address.optional(),
    accounts: z.record(text(200), z.record(text(200), key)).optional(),
    privateOrigins: z.array(origin).max(64, "must have at most 64 entries").default([]),
  })
  .superRefine((entry, context) => {
    if (entry.catalog && entry.mcp) context.addIssue("must have either catalog or mcp, not both");
    const { server, ...others } = entry.accounts ?? {};
    if (
      entry.mcp &&
      entry.accounts &&
      (Object.keys(others).length || Object.keys(server ?? {}).join() !== "token")
    )
      context.addIssue({
        code: "custom",
        path: ["accounts"],
        message:
          'must be { "server": { "token": "<secret>" } }, the one secret an MCP server can have',
      });
  });

const atMost = (most: number) =>
  [
    (entries: object) => Object.keys(entries).length <= most,
    `must have at most ${most} entries`,
  ] as const;
/**
 * One account or plugin, with the first `field` of it that nobody here knows. `read` is null where it
 * can't be read and has such a field: then it is of a later version, and `left` is what is left.
 */
const entryOf = <Entry extends z.ZodObject>(entry: Entry) =>
  z.unknown().transform((value, context) => {
    const read = entry.safeParse(value, { reportInput: true });
    const fields = typeof value === "object" && !Array.isArray(value) ? { ...value } : {};
    const field = Object.keys(fields).find((name) => !Object.hasOwn(entry.shape, name));
    if (read.success || field !== undefined)
      return { read: read.data ?? null, field, left: leftOf.parse(fields) };
    context.issues.push(...(read.error.issues as typeof context.issues));
    return z.NEVER;
  });
const leftOf = z.object({
  name: text(80).optional().catch(undefined),
  engine: text(100).optional().catch(undefined),
  required: z.boolean().default(false).catch(true),
});
const hours = "must be a whole number from 1 to 8760, or null for no limit";
const settingsSchema = z.object({
  name: text(80).optional(),
  supportUrl: z.url({ protocol: /^https$/u, error: "must be an https address" }).optional(),
  accounts: z
    .record(key, entryOf(account))
    .refine(...atMost(20))
    .refine(
      (accounts) => Object.values(accounts).filter(({ read }) => read?.default).length <= 1,
      "must have at most one default",
    )
    .default({}),
  plugins: z
    .record(key, entryOf(plugin))
    .refine(...atMost(100))
    .default({}),
  limits: z
    .looseObject({
      access: z.string().optional(),
      companyOnly: z.array(z.string()).default([]),
    })
    .default({ companyOnly: [] }),
  offlineHours: z.int(hours).min(1, hours).max(8_760, hours).nullable().default(24),
});

/** Not of this version. `company` is the lock's (`parseCompanyFolder`), and no word of the rules. */
const isNews = (field: string) =>
  field !== "company" && !Object.hasOwn(settingsSchema.shape, field);

/** The rules, whole, or why they cannot be used. */
export function parseCompanyRules(bundle: CompanyBundle): CompanyParse {
  const read = readSettings(bundle);
  if ("problem" in read) return { ok: false, problem: read.problem };
  const parsed = settingsSchema.safeParse(read.settings, { reportInput: true });
  if (!parsed.success) return { ok: false, problem: settingsProblem(parsed.error) };
  const settings = parsed.data;

  const folders = foldersOf(bundle.files);
  for (const [name, files] of folders.skills) {
    if (!companyKeyPattern.test(name)) return { ok: false, problem: `skills/${name} ${keyed}.` };
    if (!files.has("SKILL.md")) return { ok: false, problem: `skills/${name} has no SKILL.md.` };
  }
  if (folders.skills.size > 64)
    return { ok: false, problem: `There are ${folders.skills.size} skills. At most 64 fit.` };

  const { unknown, ...limits } = limitsOf(settings.limits);
  const later = [
    ...Object.keys(read.settings as object).filter(isNews),
    ...unknown,
    ...folders.unknown,
  ];
  const plugins = new Map<string, CompanyPlugin>();
  for (const [name, { read: entry, left, field }] of Object.entries(settings.plugins)) {
    const files = folders.plugins.get(name);
    const from: CompanyPlugin["from"] | null = entry?.catalog
      ? { kind: "catalog", id: entry.catalog }
      : entry?.mcp
        ? { kind: "mcp", url: entry.mcp }
        : entry && files
          ? { kind: "files", files }
          : field !== undefined
            ? { kind: "later" }
            : null;
    if (!from)
      return {
        ok: false,
        problem: `In settings.json, plugins.${name} needs its files in plugins/${name}/, or a catalog or mcp entry.`,
      };
    if (from.kind === "later") later.push(`plugins.${name}.${field}`);
    plugins.set(name, {
      name: left.name ?? null,
      required: left.required,
      from,
      accounts: entry?.accounts ?? {},
      privateOrigins: entry?.privateOrigins ?? [],
    });
  }
  const instructions = bundle.files["AGENTS.md"];
  // Every Run carries it, beside Opensteer's own guide.
  const kilobytes = Math.ceil(new TextEncoder().encode(instructions).byteLength / 1_024);
  if (kilobytes > 64)
    return { ok: false, problem: `AGENTS.md has ${kilobytes} KB. At most 64 KB fit.` };
  const rules: CompanyRules = {
    revision: bundle.revision,
    name: settings.name ?? null,
    supportUrl: settings.supportUrl ?? null,
    instructions: instructions?.trim() ? instructions : null,
    skills: folders.skills,
    accounts: new Map(
      Object.entries(settings.accounts).map(([name, { read: entry, left, field }]) => {
        if (!entry) later.push(`accounts.${name}.${field}`);
        const { source = "", models = entry ? null : {} } = entry ?? {};
        return [
          name,
          {
            name: left.name ?? name,
            engine: left.engine ?? "",
            source,
            baseUrl: entry?.baseUrl ?? null,
            secret: entry?.secret ?? null,
            default: entry?.default ?? false,
            models,
            modelIds:
              models &&
              new Set(
                Object.keys(models).flatMap((id) => [
                  id,
                  canonicalModelReference(id, source).modelId,
                ]),
              ),
          },
        ];
      }),
    ),
    plugins,
    limits,
    later,
    offlineHours: settings.offlineHours,
  };
  // Nobody could send them all (`companySecretsProblem`).
  if (companySecretNames(rules).size > mostEntries)
    return { ok: false, problem: `settings.json names more than ${mostEntries} secrets.` };
  return { ok: true, rules };
}

/** What it knows counts. Nobody can say how much freedom a mode it doesn't know means: the least. */
function limitsOf({
  access,
  companyOnly,
  ...others
}: z.output<typeof settingsSchema>["limits"]): CompanyLimits & {
  readonly unknown: readonly string[];
} {
  const mode = ThreadAccessModeSchema.safeParse(access).data;
  const kinds = [...new Set(companyOnly)];
  const isKnown = (kind: string): kind is CompanyOnly => CompanyOnlySchema.safeParse(kind).success;
  return {
    access: mode ?? (access === undefined ? null : "approval-required"),
    companyOnly: kinds.filter(isKnown),
    unknown: [
      ...Object.keys(others).map((name) => `limits.${name}`),
      ...(access === undefined || mode ? [] : [`limits.access ${access}`]),
      ...kinds.filter((kind) => !isKnown(kind)).map((kind) => `limits.companyOnly ${kind}`),
    ],
  };
}

/** What IT put on the computer: the files, and beside them the secrets they name. */
interface CompanyFolder extends CompanyBundle {
  /** By name, as each file of `secrets/` has it. */
  readonly secrets: Readonly<Record<string, string>>;
}
export type CompanyFolderParse =
  | {
      readonly ok: true;
      readonly rules: CompanyRules;
      /** Those of the folder the rules can name. One they do name may be missing. */
      readonly secrets: ReadonlyMap<string, string>;
    }
  | { readonly ok: true; readonly lock: string }
  | { readonly ok: false; readonly problem: string };

/**
 * The System folder: the same rules, or only the address of the one company this computer belongs
 * to (`lock`). A company server cannot lock a computer, so there `company` means nothing.
 */
export function parseCompanyFolder(folder: CompanyFolder): CompanyFolderParse {
  const secretsProblem = companySecretsProblem(folder.secrets);
  if (secretsProblem) return { ok: false, problem: secretsProblem };
  const read = readSettings(folder);
  if ("problem" in read) return { ok: false, problem: read.problem };
  const { settings } = read;
  if (typeof settings === "object" && settings !== null && "company" in settings) {
    const lock =
      typeof settings.company === "string" ? companyServerOrigin(settings.company) : null;
    if (!lock)
      return {
        ok: false,
        problem:
          "In settings.json, company must be the address of a company server, such as https://opensteer.example.com.",
      };
    // A field of a later version is no rule beside it.
    const alone =
      Object.keys(settings).every((field) => field === "company" || isNews(field)) &&
      Object.keys(folder.files).length === 1 &&
      Object.keys(folder.secrets).length === 0;
    return alone
      ? { ok: true, lock }
      : {
          ok: false,
          problem:
            "settings.json names a company server, so the System folder cannot hold anything else.",
        };
  }
  const parsed = parseCompanyRules(folder);
  if (!parsed.ok) return parsed;
  return {
    ...parsed,
    secrets: new Map(
      Object.entries(folder.secrets).flatMap(([name, value]) => {
        // An editor ends the file with a line break. A secret is one line, so it is never part of it.
        const secret = value.replace(/^\uFEFF/u, "").replace(/[\r\n]+$/u, "");
        return companyKeyPattern.test(name) && secret ? [[name, secret] as const] : [];
      }),
    ),
  };
}

/**
 * The company server an address means, or null. Its origin is the company's identity. A person may
 * leave out `https://`; plain HTTP only reaches this computer.
 */
export function companyServerOrigin(typed: string): string | null {
  const value = typed.trim();
  const url = plainAddress(/^[a-z][a-z0-9+.-]*:\/\//iu.test(value) ? value : `https://${value}`);
  return url && isBareOrigin(url) && isSecureOrLoopbackOrigin(url) ? url.origin : null;
}

/** The names of the secrets the rules use. */
export function companySecretNames(
  rules: Pick<CompanyRules, "accounts" | "plugins">,
): ReadonlySet<string> {
  return new Set([
    ...[...rules.accounts.values()].flatMap(({ secret }) => (secret === null ? [] : [secret])),
    ...[...rules.plugins.values()].flatMap(({ accounts }) =>
      Object.values(accounts).flatMap((fields) => Object.values(fields)),
    ),
  ]);
}

function readSettings({
  files,
}: CompanyBundle): { readonly settings: unknown } | { readonly problem: string } {
  if (tooMany(files)) return { problem: `There are more than ${mostEntries} files.` };
  const paths = Object.keys(files);
  const outside = paths.find(
    (path) =>
      // oxlint-disable-next-line no-control-regex -- Control characters are what it refuses.
      /[\\\x00-\x1f\x7f-\x9f]/u.test(path) ||
      path.split("/").some((name) => !name || name === "." || name === ".."),
  );
  // They are written to disk by these names, on any system.
  const wrong = outside === undefined ? impossibleOnWindows(paths) : { path: outside };
  if (wrong)
    return {
      problem:
        wrong.like === undefined
          ? `${JSON.stringify(wrong.path)} cannot be the name of a company file.`
          : `${JSON.stringify(wrong.like)} and ${JSON.stringify(wrong.path)} are one file on some computers.`,
    };
  const settings = files["settings.json"];
  if (settings === undefined) return { settings: {} };
  try {
    return { settings: JSON.parse(settings.replace(/^\uFEFF/u, "")) };
  } catch {
    return { problem: "settings.json is not valid JSON." };
  }
}

/** Each skill's and each plugin's own files, and once each kind of file that is neither. */
function foldersOf(files: CompanyBundle["files"]) {
  const folders = {
    skills: new Map<string, Map<string, string>>(),
    plugins: new Map<string, Map<string, string>>(),
  };
  const unknown = new Set<string>();
  for (const [path, content] of Object.entries(files)) {
    const [, kind, name, rest] = /^(skills|plugins)\/([^/]+)\/(.+)$/su.exec(path) ?? [];
    if (!kind || !name || !rest) {
      if (path !== "settings.json" && path !== "AGENTS.md")
        unknown.add(/^(?!(?:skills|plugins)\/)[^/]+\//u.exec(path)?.[0] ?? path);
      continue;
    }
    const all = folders[kind as keyof typeof folders];
    all.set(name, (all.get(name) ?? new Map<string, string>()).set(rest, content));
  }
  return { ...folders, unknown };
}

const typeWords: Readonly<Record<string, string>> = {
  array: "a list",
  boolean: "true or false",
  int: "a whole number",
  number: "a number",
  object: "an object",
  record: "an object",
  string: "a text",
};
/** The first thing wrong, as one finished sentence. */
function settingsProblem(error: z.ZodError): string {
  const issue = error.issues[0]!;
  const at = issue.path.join(".");
  let what = issue.message;
  if (issue.code === "invalid_key") what = issue.issues[0]?.message ?? what;
  else if (issue.code === "invalid_type" && !what.startsWith("must "))
    what =
      issue.input === undefined
        ? "is missing"
        : `must be ${typeWords[issue.expected] ?? `of type ${issue.expected}`}`;
  return at ? `In settings.json, ${at} ${what}.` : "settings.json must hold an object.";
}
