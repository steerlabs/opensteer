/**
 * Write `plugins/defaults.lock.json`: the catalog entry and exact document of every plugin a new
 * Home gets, which each Host build carries. Suggestions is its folder's source. A Mac plugin is its
 * folder's `catalog.json` and the app that `--artifacts` holds for it:
 *
 *   <artifacts>/<id>/app.zip    the signed, notarized app, which the catalog serves as a blob
 *   <artifacts>/<id>/app.json   { "build": 12, "bundleId": "…", "tools": [...] }: its build number,
 *                               its identifier, which ends in `-dev` for a development build, and
 *                               the tool definitions exactly as its own `tools/list` returns them
 *
 * `pnpm build:mac-plugins` writes both.
 *
 *   pnpm plugins:lock [--artifacts <dir>] [--check] [--out <file> --site <url>]
 *
 * Without `--artifacts` a Mac plugin keeps the app the lock already names. `--check` writes nothing
 * and fails when the lock is not what this would write. `--site` and `--out` write the lock of a
 * development catalog, whose apps are served from there. Only released apps, notarized and from the
 * catalog's own site, go into the lock every Host build carries.
 */
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const usage = `Usage:
  pnpm plugins:lock [--artifacts <dir>] [--check] [--out <file> --site <url>]

Options:
  --artifacts <dir>  Built Mac plugins: <id>/app.zip and <id>/app.json for each
  --check            Fail when the lock is not current; write nothing
  --out <file>       Write another lock than plugins/defaults.lock.json
  --site <url>       Where its apps are served (default: https://catalog.opensteer.com/)
  -h, --help         Show this help`;

const { values } = parseArgs({
  options: {
    artifacts: { type: "string" },
    check: { type: "boolean", default: false },
    out: { type: "string" },
    site: { type: "string" },
    help: { type: "boolean", short: "h", default: false },
  },
});
if (values.help) {
  console.log(usage);
  process.exit(0);
}
const [
  { z },
  { macAppBundlePrefix },
  { unpackPluginApp },
  feed,
  { DefaultPluginLockSchema },
  core,
  disk,
  { firstPartyDocument },
] = await Promise.all([
  import("zod"),
  import("../packages/integration-core/src/local-mcp.ts"),
  import("../apps/desktop/src/plugin-apps/app-archive.ts"),
  import("@opensteer/plugin-engine-catalog/feed"),
  import("@opensteer/plugin-engine-catalog/defaults"),
  import("./catalog-snapshot/core.ts"),
  import("./catalog-snapshot/disk.ts"),
  import("./catalog-snapshot/first-party.ts"),
]);
const { serialize, sha256 } = core;

const homePlugins = ["suggestions"];
const macPlugins = ["apple-messages", "apple-calendar", "apple-contacts", "apple-reminders"];
const repository = resolve(import.meta.dirname, "..");
const lockFile = join(repository, "plugins/defaults.lock.json");
const out = resolve(values.out ?? lockFile);
if (out === lockFile && values.site)
  throw new Error("--site is a development catalog's: pass --out <file> for its lock");
const site = values.site ?? new URL(".", feed.officialCatalogUrl).href;
const json = async (path: string): Promise<unknown> => JSON.parse(await readFile(path, "utf8"));
const { description, name, minimumOS, permissions } = feed.CatalogLocalSchema.shape;
const MacPluginSchema = z.strictObject({
  name,
  description,
  minimumOS,
  permissions,
  /** What macOS calls its app. */
  app: z.string().min(1),
});
const BuiltAppSchema = z.strictObject({
  build: z.int().positive(),
  bundleId: z.string(),
  tools: feed.CatalogLocalDocumentSchema.shape.tools,
});

/** Whether Apple's ticket is stapled to an archive's app, unpacked as the desktop unpacks it. */
async function stapled(archive: string, app: string) {
  const directory = await mkdtemp(join(tmpdir(), "plugins-lock-"));
  try {
    const bundle = await unpackPluginApp(archive, directory, app);
    return await access(join(bundle, "Contents/CodeResources")).then(
      () => true,
      () => false,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const current = DefaultPluginLockSchema.parse(await json(lockFile)).plugins;
const plugins: unknown[] = [];
for (const id of homePlugins) {
  const { document, ...listed } = firstPartyDocument(
    id,
    await disk.readPluginFolder(repository, id),
  );
  const entry = { ...listed, icons: [], auth: [], sha256: sha256(serialize(document)) };
  plugins.push({ entry, document });
}
for (const id of macPlugins) {
  const { app, ...listed } = MacPluginSchema.parse(
    await json(join(repository, "plugins", id, "catalog.json")),
  );
  const kept = current.find((plugin) => plugin.entry.id === id);
  const built = values.artifacts
    ? await (async () => {
        const directory = join(values.artifacts!, id);
        const app = BuiltAppSchema.parse(await json(join(directory, "app.json")));
        return { ...app, ...(await disk.fileRecord(join(directory, "app.zip"))) };
      })()
    : kept && "server" in kept.document
      ? {
          build: kept.document.server.launch.build,
          bundleId: kept.document.server.launch.bundleId,
          tools: kept.document.tools,
          sha256: kept.document.server.launch.sha256,
          bytes: kept.document.server.launch.size,
        }
      : undefined;
  if (!built) throw new Error(`${id} has no app: pass --artifacts <dir>`);
  if (out === lockFile && built.bundleId !== `${macAppBundlePrefix}${id}`)
    throw new Error(
      `${id} is a development build, ${built.bundleId}, which no Host carries: pass --out <file> --site <url>`,
    );
  if (
    out === lockFile &&
    values.artifacts &&
    !(await stapled(join(values.artifacts, id, "app.zip"), app))
  )
    throw new Error(
      `${id} is not notarized, so every released Opensteer would refuse it: take the artifact of the Mac plugins workflow, or build it again without --skip-notarization`,
    );
  const document = {
    package: `@opensteer-plugins/${id}`,
    server: {
      kind: "app",
      platforms: ["macos"],
      launch: {
        type: "mac-app",
        bundleId: built.bundleId,
        name: app,
        url: new URL(feed.catalogBlobPath(built.sha256), site).href,
        sha256: built.sha256,
        size: built.bytes,
        build: built.build,
      },
    },
    tools: built.tools,
  };
  const entry = {
    id,
    ...listed,
    icons: [],
    platforms: ["macos"],
    size: built.bytes,
    sha256: sha256(serialize(document)),
  };
  plugins.push({
    ...(kept?.fixture && !values.artifacts ? { fixture: true } : {}),
    entry,
    document,
  });
}
const written = DefaultPluginLockSchema.safeParse(await json(out).catch(() => undefined)).data;
// The same plugins keep the time they were locked. Others are newer than every index until now, so a
// Host that carries them takes only an index published after them.
const epoch =
  written && serialize(written.plugins) === serialize(plugins)
    ? written.epoch
    : Math.floor(Date.now() / 1000);
const text = serialize(DefaultPluginLockSchema.parse({ epoch, plugins }));
if (!values.check) await writeFile(out, text);
else if (text !== (await readFile(out, "utf8")))
  throw new Error(`${out} is not current: run pnpm plugins:lock`);
