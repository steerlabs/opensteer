/**
 * Check a served catalog against the snapshot it should be. Every file the manifest lists is
 * downloaded and must match its hash and size exactly, the index must carry a pinned key's
 * signature, and the served set must pass the same relationship checks the publisher applies.
 * Every response must carry the `Cache-Control` the publisher deploys for its kind of path. No
 * request follows a redirect: one is a failure. Responses are hashed as they arrive; only the index
 * and one icon or document at a time are held. Then the Host's own feed reader reads the index,
 * asks whether it changed and prepares entries, as a Host does.
 */
import { createHash } from "node:crypto";
import {
  CatalogFeed,
  catalogSignaturePath,
  type CatalogEntry,
} from "@opensteer/plugin-engine-catalog/feed";
import {
  cacheControlFor,
  checkContent,
  publishedAt,
  retained as keptPath,
  setProblems,
  signatureProblem,
  SnapshotIndexSchema,
  snapshotPathKind,
  type Content,
  type FileRecord,
  type Manifest,
} from "./core.ts";

/** A site's `manifest.json`, or undefined when it serves none. A redirect or other answer throws. */
export async function liveManifest(url: string): Promise<Uint8Array | undefined> {
  const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(60_000) });
  if (response.status === 404) return undefined;
  if (response.status !== 200)
    throw new Error(`${url}: HTTP ${response.status}; the live release cannot be read`);
  return new Uint8Array(await response.arrayBuffer());
}

export interface ServedReport {
  readonly feedUrl: string;
  readonly checked: {
    readonly files: number;
    readonly documents: number;
    readonly icons: number;
    readonly apps: number;
    /** The retained previous release's content-addressed files, with `previous`. */
    readonly retained: number;
  };
  /** Entries the Host's reader lists. */
  readonly listed: number;
  /** Entries whose document the Host's reader took. */
  readonly prepared: readonly string[];
  readonly problems: readonly string[];
}

export async function verifyServed(input: {
  readonly feedUrl: string;
  /** The snapshot's `manifest.json`. */
  readonly manifest: Uint8Array;
  /** The previous snapshot's `manifest.json`: its documents, icons and apps must still be served. */
  readonly previous?: Uint8Array;
  /** Entries to prepare; by default the first OAuth and key-based ones and every computer plugin. */
  readonly entries?: readonly string[];
  readonly concurrency?: number;
  /** Who may sign the index; the pinned keys unless a test names its own. */
  readonly keys?: readonly string[];
}): Promise<ServedReport> {
  const problems: string[] = [];
  const manifest = JSON.parse(new TextDecoder().decode(input.manifest)) as Manifest;
  const feedUrl = new URL(input.feedUrl).href;
  const base = new URL(".", feedUrl).href;
  // One wrong header class is one problem, with an example, not thousands.
  const headerProblems = new Map<string, string>();
  const records = new Map<string, FileRecord>();
  let retained = 0;

  /** One GET, hashed as it streams; `keep` also returns its bytes. */
  const get = async (path: string, keep: boolean) => {
    const response = await fetch(new URL(path, base), {
      redirect: "manual",
      signal: AbortSignal.timeout(600_000),
    });
    if (response.status !== 200 || response.body === null) {
      await response.body?.cancel();
      problems.push(
        response.status >= 300 && response.status < 400
          ? `${path} redirects (HTTP ${response.status})`
          : `${path}: HTTP ${response.status}`,
      );
      return undefined;
    }
    const kind = snapshotPathKind(path)!;
    const served = response.headers.get("cache-control");
    const expected = cacheControlFor(path);
    if (served !== expected && !headerProblems.has(kind))
      headerProblems.set(
        kind,
        `${path}: Cache-Control is ${JSON.stringify(served)}, not ${JSON.stringify(expected)} (the ${kind} paths)`,
      );
    const hash = createHash("sha256");
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    for await (const chunk of response.body) {
      hash.update(chunk);
      bytes += chunk.byteLength;
      if (keep) chunks.push(chunk);
    }
    const record: FileRecord = { sha256: hash.digest("hex"), bytes };
    return { record, body: new Uint8Array(Buffer.concat(chunks)) };
  };
  const each = async <T>(items: T[], work: (item: T) => Promise<void>) => {
    const next = async () => {
      for (let item = items.shift(); item !== undefined; item = items.shift()) await work(item);
    };
    await Promise.all(Array.from({ length: input.concurrency ?? 8 }, next));
  };
  const report = (listed = 0, prepared: readonly string[] = []): ServedReport => {
    const count = (kind: string) =>
      [...records.keys()].filter((path) => snapshotPathKind(path) === kind).length;
    return {
      feedUrl: input.feedUrl,
      checked: {
        files: records.size,
        documents: count("document"),
        icons: count("icon"),
        apps: count("blob"),
        retained,
      },
      listed,
      prepared,
      problems: [...new Set([...problems, ...headerProblems.values()])],
    };
  };

  // Paths come from a file; only those the layout allows are requested.
  const earlier =
    input.previous === undefined
      ? {}
      : ((JSON.parse(new TextDecoder().decode(input.previous)) as Manifest).files ?? {});
  for (const path of [...Object.keys(manifest.files ?? {}), ...Object.keys(earlier)])
    if (snapshotPathKind(path) === undefined)
      problems.push(`the manifest lists ${JSON.stringify(path)}, which has no place in a snapshot`);
  if (problems.length > 0) return report();

  // The index first: exactly the manifest's, or nothing else is worth reading.
  const index = await get("index.json", true);
  if (index === undefined) return report();
  if (index.record.sha256 !== manifest.feed.sha256) {
    problems.push("the served index.json is not the manifest's");
    return report();
  }
  records.set("index.json", index.record);
  const signature = await get(catalogSignaturePath, true);
  const unsigned = signature && signatureProblem(index.body, signature.body, input.keys);
  if (unsigned) problems.push(unsigned);
  const servedManifest = await get("manifest.json", true);
  if (servedManifest && publishedAt(servedManifest.body, input.manifest) === undefined)
    problems.push("the served manifest.json is not this snapshot's manifest as published");

  // Each document is checked as the index lists it, while it is held; then only its hash is kept.
  const checked = SnapshotIndexSchema.parse(JSON.parse(new TextDecoder().decode(index.body)));
  const entries: CatalogEntry[] = [...checked.apps, ...checked.local];
  const listedAs = new Map(entries.map((entry) => [entry.source, entry]));
  const contents = new Map<string, Content>();
  await each(
    Object.keys(manifest.files).filter((path) => path !== "index.json"),
    async (path) => {
      const held = ["icon", "document"].includes(snapshotPathKind(path)!);
      const fetched = await get(path, held);
      if (fetched === undefined) return;
      records.set(path, fetched.record);
      if (held) contents.set(path, checkContent(path, fetched.body, listedAs.get(path)));
    },
  );
  problems.push(
    ...(await setProblems({
      manifest: input.manifest,
      index: index.body,
      records,
      content: (path) => contents.get(path) ?? {},
    })),
  );

  // The live release's documents, icons and apps, which installs that read its index still need.
  await each(
    Object.entries(earlier).filter(([path]) => keptPath(path) && !records.has(path)),
    async ([path, expected]) => {
      const fetched = await get(path, false);
      if (fetched === undefined) return;
      retained++;
      if (fetched.record.sha256 !== expected.sha256)
        problems.push(`${path}: the previous release's file is served with other bytes`);
    },
  );

  const feed = new CatalogFeed({ url: feedUrl, ...(input.keys ? { keys: input.keys } : {}) });
  const prepared: string[] = [];
  try {
    await feed.read();
    // Again, as an hour later: the site confirms the index or serves the same one.
    const { epoch, ...listing } = await feed.read();
    const listed = [...listing.apps, ...listing.local];
    if (epoch !== checked.epoch || listed.length !== entries.length)
      problems.push("the Host's reader is given another index than the one checked");
    const wanted = input.entries?.length
      ? input.entries
      : [
          ...(["oauth2", "secrets"] as const).flatMap(
            (kind) =>
              listing.apps.find(
                ({ auth }) => auth.length > 0 && auth.every((method) => method.kind === kind),
              )?.id ?? [],
          ),
          ...listing.local.map(({ id }) => id),
        ];
    for (const id of wanted) {
      const entry = listed.find((candidate) => candidate.id === id);
      if (entry === undefined) throw new Error(`${id} is not in the catalog`);
      await feed.document(entry);
      prepared.push(id);
    }
    return report(listed.length, prepared);
  } catch (error) {
    problems.push(`the Host's reader: ${String(error)}`);
    return report(0, prepared);
  }
}
