import { describe, expect, test } from "vitest";
import { iconPath, serialize, sha256 } from "../scripts/catalog-snapshot/core.ts";
import {
  firstPartyDocument,
  normalizeCatalogName,
  parseFirstParty,
  type FirstPartyOverlay,
  type FirstPartyPreparedApp,
} from "../scripts/catalog-snapshot/first-party.ts";
import {
  markdownProse,
  parseRules,
  pythonComments,
  rewriteProblems,
  scriptComments,
  scriptTokens,
  type RewriteRules,
  type Source,
} from "../scripts/catalog-snapshot/rewrite.ts";
import names from "../packages/plugin-engine/upstream-names.json" with { type: "json" };
import { buildFiles, macPlugin, snapshotProblems } from "./catalog-snapshot.test-support.ts";

// The engine's shared rewrite renames what a build or a run reads; its old strings come from the
// rules data, so this file names none itself. "acme" stands in for the upstream name in prose.
const rule = (scope: string, index = 0) => {
  const found = names.rules.filter((candidate) => candidate.scope === scope)[index];
  if (found === undefined) throw new Error(`No ${scope} rule`);
  return found;
};
const pkg = rule("package");
const key = rule("manifest-key");
const table = rule("reserved-table");
const manifest = (name: string) =>
  JSON.stringify({ name, [key.from]: { title: "x" }, dependencies: { apps: "1.0.0" } }, null, 2) +
  "\n";
const source = (name: string, extra: { path: string; content: string }[] = []) => ({
  files: [
    { path: "index.ts", content: `import { tools } from "./tools/main.ts"; // acme app ${name}` },
    { path: "tools/main.ts", content: "export const tools = [];" },
    { path: "package.json", content: manifest(name) },
    ...extra,
  ],
  package: name,
});
const entry = (id: string, icons: { src: string; mimeType?: string; theme?: string }[] = []) => ({
  id,
  package: `${pkg.from}${id}`,
  name: id,
  description: `Talk to ${id}`,
  auth: [{ method: "oauth", kind: "oauth2" }],
  icons,
  source: `apps/${id}.json`,
});
const text = (bytes: Uint8Array | undefined) => new TextDecoder().decode(bytes);

/** Build from in-memory documents. */
async function build(options: {
  apps?: object[];
  sources?: Record<string, unknown>;
  icons?: Record<string, string>;
  rules?: RewriteRules;
  firstParty?: FirstPartyOverlay;
}) {
  const apps = options.apps ?? [entry("mail", [{ src: "icons/mail.svg" }]), entry("chat")];
  const sources = options.sources ?? {
    mail: source(`${pkg.from}mail`),
    chat: source(`${pkg.from}chat`),
  };
  const icons = options.icons ?? { "icons/mail.svg": "<svg/>" };
  return buildFiles({
    feed: JSON.stringify({ apps, version: 1 }),
    readSource: async (id) => (id in sources ? JSON.stringify(sources[id]) : undefined),
    readIcon: async (path) => (path in icons ? new TextEncoder().encode(icons[path]) : undefined),
    ...(options.rules ? { rules: { rules: options.rules, sha256: "f".repeat(64) } } : {}),
    ...(options.firstParty ? { firstParty: options.firstParty } : {}),
  });
}
const rules = (partial: Partial<RewriteRules>): RewriteRules => ({
  version: 1,
  names: [],
  rules: [],
  preserve: [],
  ...partial,
});
const file = (source: Source, path: string) =>
  source.files.find((candidate) => candidate.path === path)!.content!;
const documentOf = (files: ReadonlyMap<string, Uint8Array>, id: string) =>
  JSON.parse(text(files.get(`apps/${id}.json`))) as Source;

describe("catalog snapshot layout", () => {
  test("addresses each document by its hash and keeps the path today's client reads", async () => {
    const { files, failures, manifest } = await build({});
    expect(failures).toEqual([]);
    const index = JSON.parse(text(files.get("index.json")));
    for (const app of index.apps) {
      const bytes = files.get(app.source)!;
      expect(app.source).toBe(`apps/${app.id}/${sha256(bytes)}.json`);
      expect(app.sha256).toBe(sha256(bytes));
      // Both lookups are present, with the same bytes.
      expect(Buffer.from(files.get(`apps/${app.id}.json`)!).equals(bytes)).toBe(true);
      // Both resolve against the index's own URL, from any base.
      for (const base of ["https://catalog.example/index.json", "http://127.0.0.1:9/x/index.json"])
        expect(new URL(app.source, base).href).toBe(
          new URL(`apps/${app.id}/${app.sha256}.json`, new URL(".", base)).href,
        );
    }
    const [mail] = index.apps;
    expect(mail.icons[0].src).toBe(`icons/${sha256("<svg/>")}.svg`);
    expect([...files.keys()].sort()).toEqual(
      [
        "apps/chat.json",
        index.apps[1].source,
        "apps/mail.json",
        mail.source,
        mail.icons[0].src,
        "index.json",
        "manifest.json",
      ].sort(),
    );
    expect(manifest).toMatchObject({ version: 2, entries: 2, documents: 2, icons: 1, rules: null });
    expect(await snapshotProblems(files)).toEqual([]);
  });

  test("is byte-identical across runs and independent of the served formatting", async () => {
    const first = await build({});
    const second = await build({});
    expect([...second.files]).toEqual([...first.files]);
    expect(serialize({ b: [2, { d: 1, c: 0 }], a: "x" })).toBe(
      '{\n  "a": "x",\n  "b": [\n    2,\n    {\n      "c": 0,\n      "d": 1\n    }\n  ]\n}\n',
    );
  });

  test("lists an id repeated with an identical entry once, and fails one repeated differently", async () => {
    const same = await build({ apps: [entry("mail"), entry("chat"), entry("mail")] });
    expect(same.failures).toEqual([]);
    expect(same.manifest).toMatchObject({ entries: 2, duplicateIds: ["mail"] });
    const ids = JSON.parse(text(same.files.get("index.json"))).apps.map(
      (app: { id: string }) => app.id,
    );
    expect(ids).toEqual(["mail", "chat"]);

    const different = await build({
      apps: [entry("mail"), entry("chat"), { ...entry("mail"), description: "Other" }],
    });
    expect(different.failures).toEqual([
      { document: "index.json#/apps/2", reason: "mail is listed again with different fields" },
    ]);
  });

  test("lists every document it cannot use instead of stopping at the first", async () => {
    const { failures } = await build({
      apps: [
        entry("mail"),
        entry("chat"),
        entry("gone"),
        entry("../up"),
        entry("x", [{ src: "https://cdn.example/a.svg" }]),
      ],
      sources: {
        mail: { ...source(`${pkg.from}mail`), package: `${pkg.from}other` },
        chat: { package: `${pkg.from}chat` },
        x: source(`${pkg.from}x`),
      },
      icons: {},
    });
    expect(failures.map((failure) => [failure.document, failure.reason.slice(0, 30)])).toEqual([
      ["apps/mail.json", `package.json names ${pkg.to}ma`.slice(0, 30)],
      ["apps/chat.json", "not a catalog source: files: I"],
      ["apps/gone.json", "the feed has no source documen"],
      ["index.json#/apps/3", 'id "../up" cannot name a file'],
      ["index.json#/apps/4", "icon https://cdn.example/a.svg"],
    ]);
  });

  test("reads only icons that stay inside the feed", () => {
    expect(iconPath("icons/a.svg")).toBe("icons/a.svg");
    expect(iconPath("./icons/a.svg")).toBe("icons/a.svg");
    for (const outside of [
      "../a.svg",
      "/a.svg",
      "https://cdn.example/a.svg",
      "icons/a.svg?x=1",
      "index.json",
      "data:image/png;base64,AA==",
      "icons/.hidden",
    ])
      expect(iconPath(outside)).toBeUndefined();
  });
});

describe("icons", () => {
  test("are svg, png or webp, and their bytes are that type", async () => {
    const png = "\x89PNG\r\n\x1a\n....";
    const webp = "RIFF\x10\x00\x00\x00WEBPVP8 ";
    const svg = '\ufeff<?xml version="1.0"?>\n<!-- logo -->\n<!DOCTYPE svg>\n<svg xmlns="x"/>';
    const icons: Record<string, string> = {
      "icons/a.png": png,
      "icons/b.webp": webp,
      "icons/c.svg": svg,
      "icons/d.gif": "GIF89a",
      "icons/e.png": "<svg/>",
      "icons/f.webp": "RIFF\x10\x00\x00\x00WAVE",
      "icons/g.svg": "<html><svg/></html>",
      "icons/h.svg": "<svgx/>",
      // A doctype with an internal subset, as an Illustrator export writes it.
      "icons/i.svg": '<!DOCTYPE svg PUBLIC "x" "y" [\r\n\t<!ENTITY a "b">\r\n]>\r\n<svg>',
      "icons/j.svg": '<!DOCTYPE html [<!ENTITY a "b">]><html>',
    };
    const apps = Object.keys(icons).map((src, index) => entry(`app${index}`, [{ src }]));
    const sources = Object.fromEntries(apps.map((app) => [app.id, source(`${pkg.from}${app.id}`)]));
    const { failures } = await buildFiles({
      feed: JSON.stringify({ apps, version: 1 }),
      readSource: async (id) => JSON.stringify(sources[id]),
      // Binary signatures byte for byte; SVG as UTF-8 text.
      readIcon: async (path) =>
        path.endsWith(".svg")
          ? new TextEncoder().encode(icons[path])
          : Uint8Array.from(icons[path]!, (char) => char.charCodeAt(0)),
    });
    expect(failures.map((failure) => failure.reason)).toEqual([
      "icon icons/d.gif: icons are svg, png, webp, not .gif",
      "icon icons/e.png: not a PNG image",
      "icon icons/f.webp: not a WebP image",
      "icon icons/g.svg: not an SVG image (no <svg> root)",
      "icon icons/h.svg: not an SVG image (no <svg> root)",
      "icon icons/j.svg: not an SVG image (no <svg> root)",
    ]);
  });
});

describe("snapshot relationships", () => {
  /** The snapshot's files with one changed and the manifest fixed up to match, as an attacker would. */
  async function tampered(change: (files: Map<string, Uint8Array>) => void) {
    const files = new Map((await build({})).files);
    change(files);
    const manifest = JSON.parse(text(files.get("manifest.json")));
    manifest.files = Object.fromEntries(
      [...files.keys()]
        .filter((path) => path !== "manifest.json")
        .sort()
        .map((path) => [
          path,
          { sha256: sha256(files.get(path)!), bytes: files.get(path)!.byteLength },
        ]),
    );
    manifest.feed = manifest.files["index.json"];
    files.set("manifest.json", new TextEncoder().encode(serialize(manifest)));
    return snapshotProblems(files);
  }

  test("refuses a document whose bytes are not the index's hash, even with the manifest fixed up", async () => {
    const problems = await tampered((files) => {
      const index = JSON.parse(text(files.get("index.json")));
      const path = index.apps[0].source;
      const edited = new TextEncoder().encode(
        text(files.get(path)).replace("acme app", "evil app"),
      );
      files.set(path, edited);
      files.set("apps/mail.json", edited);
    });
    expect(problems).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/mail.*not named by its hash/u),
        "mail: no document with its hash",
      ]),
    );
  });

  test("refuses a dotfile, an unlisted extra, an icon outside icons/ and a different legacy copy", async () => {
    expect(await tampered((files) => files.set(".env", new Uint8Array([1])))).toContain(
      ".env has no place in a snapshot",
    );
    expect(
      await tampered((files) => files.set("apps/.hidden.json", new Uint8Array([1]))),
    ).toContain("apps/.hidden.json has no place in a snapshot");
    const [extra] = await tampered((files) =>
      files.set(`icons/${"a".repeat(64)}.svg`, new Uint8Array([1])),
    );
    expect(extra).toMatch(/is not named by its hash/u);
    const moved = await tampered((files) => {
      const index = JSON.parse(text(files.get("index.json")));
      // The icon moved to a document's path.
      const icon = files.get(index.apps[0].icons[0].src)!;
      files.delete(index.apps[0].icons[0].src);
      index.apps[0].icons[0].src = index.apps[1].source;
      files.set(index.apps[1].source, icon);
      files.set("index.json", new TextEncoder().encode(serialize(index)));
    });
    expect(moved).toEqual(
      expect.arrayContaining([expect.stringMatching(/icon apps\/chat\/.* is not a file/u)]),
    );
    const legacy = await tampered((files) =>
      files.set("apps/chat.json", new TextEncoder().encode("{}")),
    );
    expect(legacy).toContain("chat: apps/chat.json is not the same document");
  });

  test("refuses files that differ from an untouched manifest", async () => {
    const files = new Map((await build({})).files);
    files.set("apps/extra.json", new Uint8Array([1]));
    files.delete("apps/chat.json");
    expect(await snapshotProblems(files)).toEqual(
      expect.arrayContaining([
        "apps/chat.json is missing",
        "apps/extra.json is not in the manifest",
      ]),
    );
  });
});

describe("plugins that run on a computer", () => {
  const archive = new TextEncoder().encode("a signed app");

  test("are listed with their document, icon and app, each at its content address", async () => {
    const mac = macPlugin(archive);
    const { files, failures, manifest } = await buildFiles({
      feed: JSON.stringify({ version: 1, apps: [] }),
      readSource: async () => undefined,
      readIcon: async () => undefined,
      local: [mac],
      archive,
      epoch: 7,
    });
    expect(failures).toEqual([]);
    const index = JSON.parse(text(files.get("index.json")));
    expect(index).toEqual({
      version: 1,
      epoch: 7,
      apps: [],
      local: [
        {
          ...mac.plugin.entry,
          icons: [{ src: `icons/${sha256("<svg/>")}.svg` }],
          source: `local/demo-mac/${mac.plugin.entry.sha256}.json`,
        },
      ],
    });
    // The document as the lock holds it, tool metadata included, and the app it names.
    expect(JSON.parse(text(files.get(index.local[0].source)))).toEqual(mac.plugin.document);
    expect(files.get(`blobs/${sha256(archive)}.zip`)).toEqual(archive);
    expect(manifest).toMatchObject({ entries: 1, documents: 1, icons: 1 });
    expect(await snapshotProblems(files)).toEqual([]);
    const missing = new Map(files);
    missing.delete(`blobs/${sha256(archive)}.zip`);
    expect(await snapshotProblems(missing)).toContain("demo-mac: its app is not in the snapshot");
  });

  test("leave their earlier apps behind for whoever goes back to one", async () => {
    const earlier = new TextEncoder().encode("the app before");
    const blob = (bytes: Uint8Array) => `blobs/${sha256(bytes)}.zip`;
    const { files, failures, manifest } = await buildFiles({
      feed: JSON.stringify({ version: 1, apps: [] }),
      readSource: async () => undefined,
      readIcon: async () => undefined,
      local: [macPlugin(archive)],
      archive,
      shipped: new Map([earlier, archive].map((bytes) => [blob(bytes), bytes])),
    });
    expect(failures).toEqual([]);
    // The manifest is the list of every app ever shipped, the one the index names included.
    expect(Object.keys(manifest.files).filter((path) => path.startsWith("blobs/"))).toEqual(
      [blob(archive), blob(earlier)].sort(),
    );
    expect(files.get(blob(earlier))).toEqual(earlier);
    expect(await snapshotProblems(files)).toEqual([]);
  });

  test("are refused without a real app, with another app, without an icon or with an app's id", async () => {
    const mac = macPlugin(archive);
    const local = [
      { ...mac, plugin: { ...mac.plugin, fixture: true as const } },
      { ...mac, icon: undefined },
      macPlugin(new TextEncoder().encode("another app")),
      mac,
    ];
    const { failures } = await buildFiles({
      feed: JSON.stringify({ version: 1, apps: [entry("demo-mac")] }),
      readSource: async () => JSON.stringify(source(`${pkg.from}demo-mac`)),
      readIcon: async () => undefined,
      local,
      archive,
    });
    expect(failures.map(({ reason }) => reason)).toEqual([
      "demo-mac: its app was never built (pnpm plugins:lock --artifacts)",
      "demo-mac: it has no icon.svg or icon.png",
      "demo-mac: its app is not the one it names",
      "demo-mac is also the id of an app; rename one in scripts/catalog-snapshot/first-party.json",
    ]);
  });
});

describe("scoped rewrite rules", () => {
  const scoped = rules({
    names: ["acme"],
    rules: [
      { id: "prose", scope: "markdown", from: "Acme", to: "Opensteer" },
      { id: "comments", scope: "comments", from: "acme", to: "the engine" },
      {
        id: "one-off",
        scope: "text",
        from: "Acme tools",
        to: "Opensteer tools",
        documents: ["mail"],
        files: ["tools/main.ts"],
      },
    ],
    preserve: [
      { text: "Acme Cloud", reason: "upstream's hosted service" },
      { text: "User-Agent: acme/1", reason: "provider-facing identifier" },
      // Code the scopes do not reach still has to be accounted for.
      { text: "`Acme` stays", reason: "code span" },
      { text: "Acme in a fence", reason: "fenced code" },
      { text: "/acme\\/\\//u", reason: "regular expression" },
      { text: "`acme ${", reason: "template" },
      { text: "} acme`", reason: "template" },
      // A Python comment after code is left alone, like the code.
      { text: 'name = "acme"  # acme', reason: "string" },
    ],
  });
  const readme = [
    "Acme registers a client. Acme Cloud does too.",
    "Requests send `User-Agent: acme/1` and `Acme` stays in code.",
    "```",
    "Acme in a fence",
    "```",
    "![logo](data:image/png;base64,iVBORacmeQ==)",
    "",
  ].join("\n");
  const code = [
    'const ua = "User-Agent: acme/1"; // sent by acme',
    "const re = /acme\\/\\//u; /* acme block */",
    "const t = `acme ${x /* acme */} acme`;",
    'export const tools = ["Acme tools"];',
  ].join("\n");
  const mail = source(`${pkg.from}mail`, [
    { path: "README.md", content: readme },
    { path: "helper.py", content: '# acme\nname = "acme"  # acme\n' },
  ]).files.map((f) => (f.path === "tools/main.ts" ? { ...f, content: code } : f));

  test("applies the shared rewrite, then each rule only where it applies, keeping preserved, coded and encoded text", async () => {
    const { files, failures, report, manifest } = await build({
      apps: [entry("mail")],
      sources: { mail: { files: mail, package: `${pkg.from}mail` } },
      rules: scoped,
    });
    expect(failures).toEqual([]);
    const document = documentOf(files, "mail");
    // The shared rewrite's package name in all three places, and its package.json key.
    expect(document.package).toBe(`${pkg.to}mail`);
    expect(JSON.parse(file(document, "package.json"))).toEqual({
      name: `${pkg.to}mail`,
      [key.to]: { title: "x" },
      dependencies: { apps: "1.0.0" },
    });
    expect(JSON.parse(text(files.get("index.json"))).apps[0].package).toBe(`${pkg.to}mail`);
    expect(file(document, "README.md")).toBe(
      readme.replace("Acme registers", "Opensteer registers"),
    );
    expect(file(document, "tools/main.ts")).toBe(
      [
        'const ua = "User-Agent: acme/1"; // sent by the engine',
        "const re = /acme\\/\\//u; /* the engine block */",
        "const t = `acme ${x /* the engine */} acme`;",
        'export const tools = ["Opensteer tools"];',
      ].join("\n"),
    );
    expect(file(document, "helper.py")).toBe('# the engine\nname = "acme"  # acme\n');
    // Every name left is accounted for: preserved, inside code the rules do not touch, or base64.
    const left = report.remaining.map((occurrence) => [
      occurrence.location.split("#")[1],
      occurrence.reason,
    ]);
    expect(left).toEqual(
      expect.arrayContaining([
        ["README.md:1", "upstream's hosted service"],
        ["README.md:2", "provider-facing identifier"],
        ["README.md:4", "fenced code"],
        ["README.md:6", "base64"],
        ["tools/main.ts:2", "regular expression"],
      ]),
    );
    // The index entry's and the document's package names, and package.json; then the rules' edits.
    expect(report.shared).toEqual({ packages: 2, files: 1 });
    expect(report.ruleFiles).toBe(4);
    // The published manifest carries the rule file's hash, never its strings.
    expect(text(files.get("manifest.json"))).not.toMatch(/acme/iu);
    expect(manifest.rules).toBe("f".repeat(64));
  });

  test("fails a name no rule rewrites and no preserve entry keeps", async () => {
    const { failures } = await build({
      apps: [entry("mail")],
      sources: { mail: { files: mail, package: `${pkg.from}mail` } },
      // A string in code no scope reaches, and no preserve entry keeps.
      rules: { ...scoped, preserve: scoped.preserve.filter((item) => item.reason !== "string") },
    });
    const unaccounted = {
      document: "apps/mail.json#helper.py:2",
      reason: expect.stringContaining("a name remains"),
    };
    expect(failures).toEqual([unaccounted, unaccounted]);
  });

  test("refuses a rewritten package name the engine's package-name contract rejects", async () => {
    const { failures } = await build({
      apps: [entry("Mail")],
      sources: { Mail: source(`${pkg.from}Mail`) },
    });
    expect(failures).toEqual([
      { document: "apps/Mail.json", reason: `${pkg.to}Mail is not a valid package name` },
    ]);
  });

  test("fails a document the shared rewrite cannot rewrite exactly", async () => {
    const both = JSON.stringify({ name: `${pkg.from}mail`, [key.from]: {}, [key.to]: {} });
    const { failures } = await build({
      apps: [entry("mail")],
      sources: {
        mail: {
          package: `${pkg.from}mail`,
          files: source(`${pkg.from}mail`).files.map((f) =>
            f.path === "package.json" ? { ...f, content: both } : f,
          ),
        },
      },
    });
    expect(failures).toEqual(
      expect.arrayContaining([
        { document: "apps/mail.json", reason: expect.stringMatching(/^package\.json: /u) },
      ]),
    );
  });

  test("accepts exactly the shared rewrite of a migration, and no rule's edit of one", async () => {
    const sql = `-- acme\nCREATE TABLE notes (id TEXT);\nSELECT * FROM ${table.from};\n`;
    const { files, failures } = await build({
      apps: [entry("mail")],
      sources: {
        mail: source(`${pkg.from}mail`, [{ path: "migrations/0001_init.sql", content: sql }]),
      },
      rules: rules({
        rules: [
          { id: "c", scope: "comments", from: "acme", to: "engine" },
          {
            id: "sql",
            scope: "text",
            from: "notes",
            to: "memos",
            documents: ["mail"],
            files: ["migrations/0001_init.sql"],
          },
        ],
      }),
    });
    expect(failures).toEqual([]);
    expect(file(documentOf(files, "mail"), "migrations/0001_init.sql")).toBe(
      sql.replace(table.from, table.to),
    );
    // The audit compares the catalog's edits with the shared rewrite's output: any change there fails.
    const shared: Source = {
      package: "p",
      files: [{ path: "migrations/0001_init.sql", content: sql.replace(table.from, table.to) }],
    };
    expect(
      rewriteProblems(shared, {
        ...shared,
        files: [
          {
            path: "migrations/0001_init.sql",
            content: shared.files[0]!.content!.replace("notes", "memos"),
          },
        ],
      }),
    ).toEqual(["migrations/0001_init.sql: a migration changed"]);
  });

  test("refuses a rewrite that breaks an import, a JSON file or encoded data", () => {
    const original: Source = {
      package: "p",
      files: [
        {
          path: "index.ts",
          content: 'import { a } from "./lib/a.js";\nconst logo = "data:image/png;base64,AAAA";',
        },
        { path: "lib/a.ts", content: "export const a = 1;" },
        { path: "spec.json", content: '{"a":"acme"}' },
        { path: "ui/public/x.png", content: "AAAA", encoding: "base64" },
      ],
    };
    const edit = (path: string, content: string, encoding?: string): Source => ({
      ...original,
      files: original.files.map((f) =>
        f.path === path ? { ...f, content, ...(encoding ? { encoding } : {}) } : f,
      ),
    });
    expect(rewriteProblems(original, original)).toEqual([]);
    expect(
      rewriteProblems(
        original,
        edit(
          "index.ts",
          'import { a } from "./lib/b.js";\nconst logo = "data:image/png;base64,AAAA";',
        ),
      ),
    ).toEqual(["index.ts: a relative import changed"]);
    expect(
      rewriteProblems(
        original,
        edit(
          "index.ts",
          'import { a } from "./lib/a.js";\nconst logo = "data:image/png;base64,AAAB";',
        ),
      ),
    ).toEqual(["index.ts: a data URI or base64 run changed"]);
    expect(rewriteProblems(original, edit("spec.json", '{"a":"ac"me"}'))).toEqual([
      "spec.json: no longer parses as JSON",
    ]);
    expect(rewriteProblems(original, edit("ui/public/x.png", "AAAB", "base64"))).toEqual([
      "ui/public/x.png: a non-text file changed",
    ]);
  });

  test("finds prose and comments without touching code, strings or regular expressions", () => {
    const prose = (value: string) => markdownProse(value).map(([a, b]) => value.slice(a, b));
    expect(prose("a `b` c\n```\nd\n```\ne ``f ` g`` h")).toEqual(["a ", " c\n", "e ", " h"]);
    const comments = (value: string, find = scriptComments) =>
      find(value).map(([a, b]) => value.slice(a, b));
    expect(comments('a("//x"); b = 1 / 2; // c\nd = /\\/\\/*/; /* e */ `${"//"}` // f')).toEqual([
      "// c",
      "/* e */",
      "// f",
    ]);
    // Python: full-line comments only, never a `#` in a string or after code.
    expect(
      comments("x = '''\n# not\n'''  # after code\n  # yes\n\"#\"\n# also", pythonComments),
    ).toEqual(["# yes", "# also"]);
    // A regular expression after an `if` condition is code, and so is `//` inside it.
    expect(
      comments("if (ok) /[/*] acme */u.test(s); // acme\nconst t = `${a}//`; /* b */"),
    ).toEqual(["// acme", "/* b */"]);
  });

  test("leaves code exactly as it was under a comments or prose rule, and never touches a migration", async () => {
    const regex = "if (ok) /[/*] acme */u.test(s); // acme\n";
    const { files, failures } = await build({
      apps: [entry("mail")],
      sources: {
        mail: source(`${pkg.from}mail`, [
          { path: "check.ts", content: regex },
          { path: "migrations/0001_init.sql", content: "-- acme\nselect 1;\n" },
        ]),
      },
      rules: rules({
        rules: [
          { id: "c", scope: "comments", from: "acme", to: "engine" },
          {
            id: "sql",
            scope: "text",
            from: "acme",
            to: "engine",
            documents: ["mail"],
            files: ["migrations/0001_init.sql"],
          },
        ],
      }),
    });
    expect(failures).toEqual([]);
    const document = documentOf(files, "mail");
    expect(file(document, "check.ts")).toBe("if (ok) /[/*] acme */u.test(s); // engine\n");
    expect(file(document, "migrations/0001_init.sql")).toBe("-- acme\nselect 1;\n");

    // A comment rule whose replacement ends the comment early changes the code, and fails.
    const broken = await build({
      apps: [entry("mail")],
      sources: { mail: source(`${pkg.from}mail`, [{ path: "a.ts", content: "/* acme */ x;" }]) },
      rules: rules({ rules: [{ id: "c", scope: "comments", from: "acme", to: "*/ y; /*" }] }),
    });
    expect(broken.failures).toEqual([
      { document: "apps/mail.json", reason: "a.ts: rule c changed text outside its scope" },
    ]);
    const original: Source = {
      package: "p",
      files: [{ path: "db/migrations/1.sql", content: "select 1;" }],
    };
    expect(
      rewriteProblems(original, {
        ...original,
        files: [{ path: "db/migrations/1.sql", content: "select 2;" }],
      }),
    ).toEqual(["db/migrations/1.sql: a migration changed"]);
  });

  test("never adds or removes a line break in a comment, which can change what code does", async () => {
    // `return /* note */ 42;` returns 42; with a line break in the comment it returns nothing,
    // though the tokens are the same: whether a line break precedes `42` is what differs.
    const returns = "function f() {\n  return /* note */ 42;\n}\n";
    const tokens = (value: string) => scriptTokens("a.ts", value).tokens;
    expect(tokens(returns.replace("note", "a\nb"))).not.toEqual(tokens(returns));
    expect(tokens(returns.replace("note", "remark"))).toEqual(tokens(returns));
    const run = (content: string) =>
      build({
        apps: [entry("mail")],
        sources: { mail: source(`${pkg.from}mail`, [{ path: "a.ts", content }]) },
        // Built directly: a rule file with this rule is refused when it is read (below).
        rules: rules({ rules: [{ id: "c", scope: "comments", from: "note", to: "a\nb" }] }),
      });
    expect((await run(returns)).failures).toEqual([
      { document: "apps/mail.json", reason: "a.ts: rule c changed text outside its scope" },
    ]);
    // Where the code after the comment does not change, the comment's own line breaks still may not.
    expect((await run("/* note */\nx;\n")).failures).toEqual([
      { document: "apps/mail.json", reason: "a.ts: rule c changed the line breaks in a comment" },
    ]);
    // A rule file whose comments or prose replacement adds or removes a line break is refused.
    const file = (rule: object) =>
      JSON.stringify({ version: 1, names: [], rules: [{ id: "r", ...rule }], preserve: [] });
    for (const rule of [
      { scope: "comments", from: "acme", to: "a\nb" },
      { scope: "comments", from: "acme", to: "a\u2028b" },
      { scope: "markdown", from: "a\nb", to: "a b" },
      { scope: "markdown", from: "a\nb", to: "a\r\nb" },
    ])
      expect(() => parseRules(file(rule))).toThrow("must have the same line breaks");
    expect(parseRules(file({ scope: "comments", from: "a\nb", to: "c\nd" })).rules).toHaveLength(1);
    expect(
      parseRules(file({ scope: "text", from: "a", to: "b\nc", documents: ["d"], files: ["f"] }))
        .rules,
    ).toHaveLength(1);
  });

  test("takes rules as JSON data with known keys only, never the shared rewrite's scopes", () => {
    const others = scoped.rules;
    const file = scoped;
    expect(parseRules(JSON.stringify(file))).toEqual(scoped);
    // A variable is set once and used by name.
    expect(
      parseRules(
        JSON.stringify({
          ...file,
          variables: { contact: "help@example.com" },
          rules: [{ id: "ua", scope: "comments", from: "a", to: "x ({{contact}})" }],
        }),
      ).rules.at(-1)?.to,
    ).toBe("x (help@example.com)");
    for (const invalid of [
      "export const renames = [];",
      JSON.stringify({ ...file, rules: [{ ...others[0], extra: 1 }] }),
      JSON.stringify({ ...file, rules: [{ ...others[0], scope: "everywhere" }] }),
      JSON.stringify({ ...file, rules: [{ id: "t", scope: "text", from: "a", to: "b" }] }),
      JSON.stringify({ ...file, rules: [others[0], others[0]] }),
      JSON.stringify({ ...file, rules: [...others, { ...others[0], id: "u", to: "{{unset}}" }] }),
      // Package names and package.json's key are the shared rewrite's alone.
      JSON.stringify({ ...file, rules: [{ id: "p", scope: "package", from: "a", to: "b" }] }),
      JSON.stringify({ ...file, rules: [{ id: "k", scope: "manifest-key", from: "a", to: "b" }] }),
      JSON.stringify({ ...file, engine: [] }),
    ])
      expect(() => parseRules(invalid)).toThrow();
  });
});

function preparedFirstParty(
  id: string,
  options: {
    title?: string;
    description?: string;
    code?: string;
    category?: string;
    replaces?: string;
    iconsFrom?: string;
  } = {},
): FirstPartyPreparedApp {
  const doc = firstPartyDocument(id, [
    { path: "index.ts", content: options.code ?? "export default {};\n" },
    {
      path: "package.json",
      content: JSON.stringify(
        {
          name: `@opensteer-plugins/${id}`,
          private: true,
          type: "module",
          dependencies: { apps: "*" },
          pluginEngine: {
            title: options.title ?? id,
            description: options.description ?? `First-party ${id}`,
          },
        },
        null,
        2,
      ),
    },
  ]);
  return {
    id,
    auth: [{ method: "oauth", kind: "oauth2" }],
    ...(options.category ? { category: options.category } : {}),
    ...(options.replaces ? { replaces: options.replaces } : {}),
    ...(options.iconsFrom ? { iconsFrom: options.iconsFrom } : {}),
    package: doc.package,
    name: doc.name,
    description: doc.description,
    document: doc.document,
  };
}

describe("first-party overlay and catalog invariants", () => {
  test("parses first-party.json strictly and rejects conflicting or unsafe entries", () => {
    const valid = {
      version: 1,
      apps: [
        {
          id: "google-calendar-mcp",
          auth: [{ kind: "oauth2", method: "oauth" }],
          replaces: "google-calendar",
        },
      ],
      rename: [{ id: "apple-calendar", to: "icloud-calendar", name: "iCloud Calendar" }],
      remove: [{ id: "youcom", keep: "yousearch", reason: "broken spec" }],
    };
    expect(parseFirstParty(JSON.stringify(valid))).toEqual(valid);
    for (const invalid of [
      JSON.stringify({ ...valid, extra: true }),
      JSON.stringify({ ...valid, apps: [{ ...valid.apps[0], extra: true }] }),
      JSON.stringify({
        ...valid,
        apps: [{ ...valid.apps[0], auth: [{ kind: "oauth2", method: "oauth", extra: 1 }] }],
      }),
      JSON.stringify({ ...valid, remove: [{ ...valid.remove[0], extra: true }] }),
      JSON.stringify({ ...valid, apps: [valid.apps[0], valid.apps[0]] }),
      JSON.stringify({
        ...valid,
        apps: [
          valid.apps[0],
          { ...valid.apps[0], id: "other-calendar", replaces: "google-calendar" },
        ],
      }),
      JSON.stringify({
        ...valid,
        apps: [
          { ...valid.apps[0], id: "first", replaces: undefined },
          { ...valid.apps[0], id: "second", replaces: "first" },
        ],
      }),
      JSON.stringify({
        ...valid,
        apps: [{ ...valid.apps[0], id: "first", replaces: undefined, iconsFrom: "first" }],
      }),
      JSON.stringify({
        ...valid,
        apps: [
          { ...valid.apps[0], id: "alpha-new", replaces: "alpha", iconsFrom: "beta" },
          { ...valid.apps[0], id: "beta-new", replaces: "beta", iconsFrom: "alpha" },
        ],
      }),
      JSON.stringify({
        ...valid,
        remove: [{ id: "google-calendar", reason: "conflicts with replaces" }],
      }),
      JSON.stringify({
        ...valid,
        remove: [{ id: "google-calendar-mcp", reason: "conflicts with apps" }],
      }),
      JSON.stringify({
        ...valid,
        remove: [{ id: "youcom", keep: "youcom", reason: "self keep" }],
      }),
      JSON.stringify({
        ...valid,
        remove: [
          { id: "youcom", keep: "yousearch", reason: "a" },
          { id: "yousearch", reason: "b" },
        ],
      }),
      JSON.stringify({ ...valid, apps: [{ ...valid.apps[0], id: "../outside" }] }),
      JSON.stringify({ ...valid, rename: [{ id: "a", to: "a", name: "A" }] }),
      JSON.stringify({ ...valid, rename: [{ id: "a", to: "google-calendar-mcp", name: "A" }] }),
      JSON.stringify({ ...valid, rename: [{ id: "youcom", to: "you", name: "You" }] }),
    ])
      expect(() => parseFirstParty(invalid)).toThrow();
  });

  test("replaces an upstream entry in place, inherits icons/category, removes broken entries, and is idempotent", async () => {
    const calendarMcp = preparedFirstParty("google-calendar-mcp", {
      title: "Google Calendar",
      description: "Official Calendar MCP",
      replaces: "google-calendar",
    });
    const overlay: FirstPartyOverlay = {
      apps: [calendarMcp],
      remove: [{ id: "youcom", keep: "yousearch", reason: "404 OpenAPI spec" }],
    };
    const apps = [
      { ...entry("gmail", [{ src: "icons/gmail.svg" }]), name: "Gmail" },
      {
        ...entry("google-calendar", [{ src: "icons/cal.svg", mimeType: "image/svg+xml" }]),
        name: "Google Calendar",
        category: "scheduling & booking",
      },
      { ...entry("yousearch", [{ src: "icons/you.svg" }]), name: "You.com" },
      { ...entry("youcom", [{ src: "icons/you2.svg" }]), name: "You.com" },
    ];
    const sources = {
      gmail: source(`${pkg.from}gmail`),
      "google-calendar": source(`${pkg.from}google-calendar`),
      yousearch: source(`${pkg.from}yousearch`),
      youcom: source(`${pkg.from}youcom`),
    };
    const icons = {
      "icons/gmail.svg": "<svg id='g'/>",
      "icons/cal.svg": "<svg id='c'/>",
      "icons/you.svg": "<svg id='y'/>",
      "icons/you2.svg": "<svg id='y2'/>",
    };

    const first = await build({ apps, sources, icons, firstParty: overlay });
    expect(first.failures).toEqual([]);
    expect(await snapshotProblems(first.files)).toEqual([]);
    expect(first.firstParty).toEqual({
      added: [],
      replaced: [{ id: "google-calendar-mcp", replaces: "google-calendar" }],
      refreshed: [],
      renamed: [],
      removed: ["youcom"],
    });
    const index = JSON.parse(text(first.files.get("index.json")));
    expect(index.apps.map((app: { id: string }) => app.id)).toEqual([
      "gmail",
      "google-calendar-mcp",
      "yousearch",
    ]);
    expect(index.apps[1]).toMatchObject({
      id: "google-calendar-mcp",
      name: "Google Calendar",
      description: "Official Calendar MCP",
      category: "scheduling & booking",
      package: "@opensteer-plugins/google-calendar-mcp",
      icons: [{ src: `icons/${sha256("<svg id='c'/>")}.svg`, mimeType: "image/svg+xml" }],
    });
    // Removed and replaced sources are omitted, and the second build from the output is byte-identical.
    expect(first.files.has("apps/google-calendar.json")).toBe(false);
    expect(first.files.has("apps/youcom.json")).toBe(false);

    const second = await buildFiles({
      feed: text(first.files.get("index.json")),
      readSource: async (id) =>
        first.files.has(`apps/${id}.json`) ? text(first.files.get(`apps/${id}.json`)) : undefined,
      readIcon: async (path) => first.files.get(path),
      firstParty: overlay,
    });
    expect(second.failures).toEqual([]);
    expect(second.firstParty).toEqual({
      added: [],
      replaced: [],
      refreshed: ["google-calendar-mcp"],
      renamed: [],
      removed: [],
    });
    expect([...second.files]).toEqual([...first.files]);
  });

  test("collapses a legacy entry and an already-appended first-party entry into the legacy slot in either order", async () => {
    const calendarMcp = preparedFirstParty("google-calendar-mcp", {
      title: "Google Calendar",
      replaces: "google-calendar",
    });
    const overlay: FirstPartyOverlay = { apps: [calendarMcp], remove: [] };
    const calEntry = {
      ...entry("google-calendar", [{ src: "icons/cal.svg" }]),
      name: "Google Calendar",
      category: "scheduling & booking",
    };
    const oldMcpEntry = {
      ...entry("google-calendar-mcp", [{ src: "icons/cal.svg" }]),
      name: "Google Calendar",
      package: "@opensteer-plugins/google-calendar-mcp",
    };
    const other = { ...entry("mail", [{ src: "icons/mail.svg" }]), name: "Mail" };
    const sources = {
      mail: source(`${pkg.from}mail`),
      "google-calendar": source(`${pkg.from}google-calendar`),
      "google-calendar-mcp": calendarMcp.document,
    };
    const icons = { "icons/cal.svg": "<svg id='c'/>", "icons/mail.svg": "<svg id='m'/>" };

    for (const apps of [
      [other, calEntry, oldMcpEntry],
      [oldMcpEntry, other, calEntry],
    ]) {
      const result = await build({ apps, sources, icons, firstParty: overlay });
      expect(result.failures).toEqual([]);
      const built = JSON.parse(text(result.files.get("index.json")));
      expect(built.apps.map((app: { id: string }) => app.id)).toEqual([
        "mail",
        "google-calendar-mcp",
      ]);
      expect(built.apps[1].category).toBe("scheduling & booking");
    }
  });

  test("places non-replacing first-party entries at the top and catches overlay errors", async () => {
    const picker = preparedFirstParty("google-drive-picker", {
      title: "Drive Picker",
      category: "productivity",
      iconsFrom: "drive",
    });
    const result = await build({
      apps: [{ ...entry("drive", [{ src: "icons/drive.svg" }]), name: "Google Drive" }],
      sources: { drive: source(`${pkg.from}drive`) },
      icons: { "icons/drive.svg": "<svg id='d'/>" },
      firstParty: { apps: [picker], remove: [] },
    });
    expect(result.failures).toEqual([]);
    const index = JSON.parse(text(result.files.get("index.json")));
    expect(index.apps.map((app: { id: string }) => app.id)).toEqual([
      "google-drive-picker",
      "drive",
    ]);
    expect(index.apps[0].icons[0].src).toBe(`icons/${sha256("<svg id='d'/>")}.svg`);

    // Missing replaces target, missing remove target, missing keep target, bad iconsFrom, and upstream id collision.
    const bad = await build({
      apps: [{ ...entry("mail", [{ src: "icons/mail.svg" }]), name: "Mail" }],
      sources: { mail: source(`${pkg.from}mail`) },
      icons: { "icons/mail.svg": "<svg/>" },
      firstParty: {
        apps: [
          preparedFirstParty("missing-target", { replaces: "does-not-exist" }),
          preparedFirstParty("mail", { title: "Mail Copy" }),
          preparedFirstParty("bad-icon", { title: "Bad Icon", iconsFrom: "no-such-app" }),
        ],
        remove: [
          { id: "never-existed", reason: "typo" },
          { id: "also-gone", keep: "missing-keep", reason: "missing keep" },
        ],
      },
    });
    expect(bad.failures.map((f) => [f.document, f.reason])).toEqual(
      expect.arrayContaining([
        [
          "first-party.json#/apps/missing-target",
          "replaces does-not-exist, which is not in the feed",
        ],
        [
          "first-party.json#/apps/mail",
          'id mail is already in the feed; set "replaces": "mail" to replace it',
        ],
        ["first-party.json#/apps/bad-icon", "iconsFrom no-such-app is not in the feed"],
        [
          "first-party.json#/apps/bad-icon",
          "bad-icon must have at least one valid light or unthemed icon",
        ],
        ["first-party.json#/remove/never-existed", "never-existed is not in the feed"],
        [
          "first-party.json#/remove/also-gone",
          "kept entry missing-keep is not in the composed feed",
        ],
      ]),
    );
  });

  test("rejects duplicate display names, duplicate packages, dark-only first-party icons, and rewritten first-party source", async () => {
    expect(normalizeCatalogName("  Google\u00A0 Calendar ")).toBe("google calendar");
    const dupNames = await build({
      apps: [
        { ...entry("cal-a"), name: "Google Calendar" },
        { ...entry("cal-b"), name: "  google\u00A0 calendar " },
      ],
      sources: {
        "cal-a": source(`${pkg.from}cal-a`),
        "cal-b": source(`${pkg.from}cal-b`),
      },
    });
    expect(dupNames.failures).toEqual([
      {
        document: "index.json#/apps/1",
        reason:
          'cal-b has duplicate display name "  google\u00A0 calendar " (already used by cal-a); replace or remove one in scripts/catalog-snapshot/first-party.json',
      },
    ]);
    // Historical snapshots with duplicate display names remain valid for `--previous` retention.
    expect(await snapshotProblems(dupNames.files)).toEqual([]);

    const dupPackages = await build({
      apps: [
        { ...entry("one"), name: "One", package: `${pkg.from}shared` },
        { ...entry("two"), name: "Two", package: `${pkg.from}shared` },
      ],
      sources: {
        one: source(`${pkg.from}shared`),
        two: source(`${pkg.from}shared`),
      },
    });
    expect(dupPackages.failures).toEqual([
      {
        document: "index.json#/apps/1",
        reason: `two has duplicate package ${pkg.to}shared (already used by one)`,
      },
    ]);

    const darkOnly = await build({
      apps: [
        {
          ...entry("legacy", [{ src: "icons/dark.svg", theme: "dark" }]),
          name: "Legacy",
        },
      ],
      sources: { legacy: source(`${pkg.from}legacy`) },
      icons: { "icons/dark.svg": "<svg/>" },
      firstParty: {
        apps: [
          preparedFirstParty("fresh", {
            title: "Fresh",
            replaces: "legacy",
            code: "// acme comment\nexport default {};\n",
          }),
        ],
        remove: [],
      },
      rules: rules({
        names: ["acme"],
        rules: [{ id: "c", scope: "comments", from: "acme", to: "opensteer" }],
      }),
    });
    expect(darkOnly.failures).toEqual([
      {
        document: "first-party.json#/apps/fresh",
        reason: "fresh must have at least one valid light or unthemed icon",
      },
      {
        document: "apps/fresh.json",
        reason:
          "first-party source was modified by upstream rewrite rules; fix the source in the repository instead",
      },
    ]);
  });

  test("lists an upstream entry under another id and name, from its own document", async () => {
    const overlay: FirstPartyOverlay = {
      apps: [],
      rename: [{ id: "apple-calendar", to: "icloud-calendar", name: "iCloud Calendar" }],
      remove: [],
    };
    const first = await build({
      apps: [{ ...entry("apple-calendar"), name: "Apple Calendar" }],
      sources: { "apple-calendar": source(`${pkg.from}apple-calendar`) },
      firstParty: overlay,
    });
    expect(first.failures).toEqual([]);
    expect(await snapshotProblems(first.files)).toEqual([]);
    expect(JSON.parse(text(first.files.get("index.json"))).apps).toMatchObject([
      { id: "icloud-calendar", name: "iCloud Calendar", package: `${pkg.to}apple-calendar` },
    ]);
    // Built again from its own output, it is already renamed; from neither, it is a stale rename.
    const again = await buildFiles({
      feed: text(first.files.get("index.json")),
      readSource: async (id) => text(first.files.get(`apps/${id}.json`)),
      readIcon: async () => undefined,
      firstParty: overlay,
    });
    expect(again.failures).toEqual([]);
    const stale = await build({ firstParty: overlay });
    expect(stale.failures).toEqual([
      {
        document: "first-party.json#/rename/apple-calendar",
        reason: "apple-calendar is not in the feed",
      },
    ]);
  });

  test("counts deduplicated icon files in manifest.icons", async () => {
    const sameSvg = "<svg id='same'/>";
    const result = await build({
      apps: [
        { ...entry("a", [{ src: "icons/a.svg" }]), name: "Alpha" },
        { ...entry("b", [{ src: "icons/b.svg" }]), name: "Beta" },
      ],
      sources: { a: source(`${pkg.from}a`), b: source(`${pkg.from}b`) },
      icons: { "icons/a.svg": sameSvg, "icons/b.svg": sameSvg },
    });
    expect(result.failures).toEqual([]);
    expect(result.manifest.icons).toBe(1);
  });

  test("refuses to overwrite an unrelated upstream package occupying a first-party id and validates data URI icons", async () => {
    const calendarMcp = preparedFirstParty("google-calendar-mcp", {
      title: "Google Calendar",
      replaces: "google-calendar",
    });
    const unrelated = {
      ...entry("google-calendar-mcp", [{ src: "icons/other.svg" }]),
      name: "Third Party Calendar",
      package: `${pkg.from}third-party-cal`,
    };
    const legacy = {
      ...entry("google-calendar", [{ src: "icons/cal.svg" }]),
      name: "Google Calendar",
    };
    const sources = {
      "google-calendar": source(`${pkg.from}google-calendar`),
      "google-calendar-mcp": source(`${pkg.from}third-party-cal`),
    };
    const icons = { "icons/cal.svg": "<svg id='c'/>", "icons/other.svg": "<svg id='o'/>" };

    // Both when the replaced target is present and when it is absent, an unrelated package at app.id fails.
    for (const apps of [[legacy, unrelated], [unrelated]]) {
      const result = await build({
        apps,
        sources,
        icons,
        firstParty: { apps: [calendarMcp], remove: [] },
      });
      expect(result.failures).toContainEqual({
        document: "first-party.json#/apps/google-calendar-mcp",
        reason: `id google-calendar-mcp is already in the feed with package ${pkg.from}third-party-cal; refusing to overwrite an unrelated entry`,
      });
    }

    // Invalid data: icon URIs fail while valid base64 inline images pass.
    const badData = await build({
      apps: [{ ...entry("bad", [{ src: "data:text/plain,hello" }]), name: "Bad" }],
      sources: { bad: source(`${pkg.from}bad`) },
      icons: {},
    });
    expect(badData.failures).toEqual([
      {
        document: "index.json#/apps/0",
        reason: "icon data:text/plain,hello is not a supported inline image",
      },
    ]);

    const goodData = await build({
      apps: [
        {
          ...entry("good", [{ src: "data:image/svg+xml;base64,PHN2Zy8+" }]),
          name: "Good",
        },
      ],
      sources: { good: source(`${pkg.from}good`) },
      icons: {},
    });
    expect(goodData.failures).toEqual([]);
  });
});
