import { lstat, mkdir, readFile, readdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { CatalogFeedEntry } from "@opensteer/plugin-engine-catalog/contracts";

const repository = fileURLToPath(new URL("../../", import.meta.url));
const packages = join(repository, "experiments/google-connectors");
const tracks = {
  "2a": {
    "google-docs-mcp": "productivity",
    "google-sheets-mcp": "productivity",
    "google-slides-mcp": "productivity",
    "google-tasks-mcp": "productivity",
    "google-people-mcp": "communication",
    "google-chat-mcp": "communication",
    "google-gmail-mcp": "communication",
    "google-drive-mcp": "productivity",
  },
  "2b": {
    "google-photos-picker": "media",
    "google-search-console-rest": "analytics",
    "google-analytics-rest": "analytics",
    "google-bigquery-rest": "analytics",
    "google-youtube-rest": "media",
  },
  "3": {
    "google-gmail-restricted-mcp": "communication",
    "google-drive-restricted-read-mcp": "productivity",
    "google-drive-restricted-write-mcp": "productivity",
    "google-chat-restricted-mcp": "communication",
  },
  qualification: {
    "google-ads-rest": "analytics",
  },
} as const;
type Track = Exclude<keyof typeof tracks, "qualification">;
type Catalog = Awaited<ReturnType<typeof catalog>>;

/** The engine's schemas and the catalog's disk helpers, loaded by the first export, not by `--help`. */
async function catalog() {
  const [{ Schema }, { CatalogFeed, CatalogFeedSource }, core, disk] = await Promise.all([
    import("effect"),
    import("@opensteer/plugin-engine-catalog/contracts"),
    import("../catalog-snapshot/core.ts"),
    import("../catalog-snapshot/disk.ts"),
  ]);
  const manifestSchema = Schema.fromJsonString(
    Schema.Struct({
      name: Schema.NonEmptyString,
      private: Schema.Literal(true),
      type: Schema.Literal("module"),
      dependencies: Schema.Struct({ apps: Schema.Literal("*") }),
      pluginEngine: Schema.Struct({
        title: Schema.NonEmptyString,
        description: Schema.NonEmptyString,
      }),
    }),
  );
  return { Schema, CatalogFeed, CatalogFeedSource, manifestSchema, ...core, ...disk };
}

async function bundle(
  { Schema, CatalogFeedSource, manifestSchema, serialize, sha256, sourcePath }: Catalog,
  id: string,
  category: string,
) {
  const directory = join(packages, id);
  const paths = ["index.ts", "package.json"];
  const contents = await readdir(directory, { withFileTypes: true });
  if (
    contents.length !== paths.length ||
    contents.some((file) => !file.isFile() || !paths.includes(file.name))
  )
    throw new Error(`${id} must contain only index.ts and package.json as regular files.`);
  const files = await Promise.all(
    paths.map(async (path) => ({
      path,
      content: await readFile(join(directory, path), "utf8"),
    })),
  );
  const manifestFile = files.find(({ path }) => path === "package.json")!;
  const manifest = Schema.decodeUnknownSync(manifestSchema, { onExcessProperty: "error" })(
    manifestFile.content,
  );
  if (manifest.name !== `@opensteer-plugins/${id}`)
    throw new Error(`${id} has an inconsistent package name.`);
  const document = Schema.decodeUnknownSync(CatalogFeedSource)({ package: manifest.name, files });
  const bytes = Buffer.from(serialize(document));
  const digest = sha256(bytes);
  const entry: CatalogFeedEntry = {
    id,
    package: manifest.name,
    name: manifest.pluginEngine.title,
    description: manifest.pluginEngine.description,
    auth: [{ kind: "oauth2", method: "oauth" }],
    category,
    icons: [],
    source: sourcePath(id, digest),
    sha256: digest,
  };
  return { entry, bytes };
}

export async function exportCatalogEntries({
  out,
  track,
  baseIndex,
}: {
  out: string;
  track: Track | "all";
  baseIndex?: string | undefined;
}) {
  const engine = await catalog();
  const {
    Schema,
    CatalogFeed,
    serialize,
    separatePlaces,
    holdLock,
    lockOf,
    stagingBeside,
    writeTree,
  } = engine;
  const { out: destination } = await separatePlaces({ out }, repository);
  const configured = Object.values(tracks)
    .flatMap((entries) => Object.keys(entries))
    .sort();
  const present = (await readdir(packages, { withFileTypes: true }))
    .filter((file) => file.isDirectory())
    .map((directory) => directory.name)
    .sort();
  if (configured.join("\n") !== present.join("\n"))
    throw new Error("The staged tracks and connector directories must match exactly.");

  const validated = await Promise.all(
    (Object.keys(tracks) as (keyof typeof tracks)[]).map(async (stage) => ({
      stage,
      bundles: await Promise.all(
        Object.entries(tracks[stage]).map(([id, category]) => bundle(engine, id, category)),
      ),
    })),
  );
  const additions = validated
    .filter(({ stage }) => track === "all" || stage === track)
    .flatMap(({ bundles }) => bundles);
  const existing: unknown =
    baseIndex === undefined
      ? { version: 1, apps: [] }
      : JSON.parse(await readFile(baseIndex, "utf8"));
  const baseline = Schema.decodeUnknownSync(CatalogFeed)(existing);
  const apps = [...baseline.apps, ...additions.map(({ entry }) => entry)];
  const seen = new Set<string>();
  for (const app of apps) {
    if (seen.has(app.id))
      throw new Error(`Duplicate catalog ID ${app.id}. The export is additive.`);
    seen.add(app.id);
  }
  Schema.decodeUnknownSync(CatalogFeed)({ version: 1, apps });
  // Preserve any additional metadata in the supplied baseline index.
  const rawBaseline = existing as { version: 1; apps: readonly unknown[] };
  const index = {
    ...rawBaseline,
    apps: [...rawBaseline.apps, ...additions.map(({ entry }) => entry)],
  };
  const files = new Map(additions.map(({ entry, bytes }) => [entry.source, bytes]));
  files.set("index.json", Buffer.from(serialize(index)));

  await mkdir(dirname(destination), { recursive: true });
  const release = await holdLock(lockOf(destination), "Google connector export");
  try {
    const exists = await lstat(destination).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return false;
      },
    );
    if (exists) throw new Error(`Choose a new output directory. ${destination} already exists.`);
    const staged = await stagingBeside(destination);
    try {
      await writeTree(staged, files);
      await rename(staged, destination);
    } finally {
      await rm(staged, { recursive: true, force: true });
    }
  } finally {
    await release();
  }
  return { directory: destination, entries: additions.map(({ entry }) => entry) };
}

const usage = `Usage:
  pnpm exec tsx scripts/google-connectors/export-catalog-entries.ts \\
    --track <2a|2b|3|all> --out <new dir outside repo> [--base-index <index.json>]

Options:
  --track <2a|2b|3|all>  Google connector track to stage
  --out <dir>            New output directory outside the repository
  --base-index <file>    Existing catalog index.json to append to (fails on duplicate ID)
  -h, --help             Show this help

Upload staged source files before replacing the published index.json.`;

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      out: { type: "string" },
      track: { type: "string" },
      "base-index": { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help) {
    console.log(usage);
    process.exit(0);
  }
  const { out, track } = values;
  if (!out || (track !== "2a" && track !== "2b" && track !== "3" && track !== "all"))
    throw new Error(
      "Use --out <new directory outside the repository> --track <2a|2b|3|all> [--base-index <file>].",
    );
  const staged = await exportCatalogEntries({ out, track, baseIndex: values["base-index"] });
  console.log(`Staged ${staged.entries.length} Google connector entries in ${staged.directory}`);
}
