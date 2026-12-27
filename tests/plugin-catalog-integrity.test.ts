import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CatalogFeed, type CatalogApp } from "@opensteer/plugin-engine-catalog/feed";
import { expect, test, type TestContext } from "vitest";
import { testKey } from "./catalog-snapshot.test-support.ts";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const document = (pkg: string, manifest = pkg) =>
  JSON.stringify({
    package: pkg,
    files: [
      { path: "index.ts", content: 'export { default } from "apps";' },
      { path: "package.json", content: JSON.stringify({ name: manifest }) },
    ],
  });
const entry = (id: string, source: string, hash: string, pkg = `@demo/${id}`): CatalogApp => ({
  id,
  package: pkg,
  name: id,
  description: "",
  auth: [],
  icons: [],
  source,
  sha256: hash,
});
const indexOf = (epoch: number, apps: CatalogApp[] = []) =>
  JSON.stringify({ version: 1, epoch, apps, local: [] });

/** A site that serves `files` and answers a conditional request with 304. */
async function site(context: TestContext, files: Record<string, string>) {
  const requested: string[] = [];
  const server = createServer((request, response) => {
    const body = files[request.url ?? ""];
    const etag = body === undefined ? undefined : `"${sha256(body)}"`;
    const unchanged = etag !== undefined && request.headers["if-none-match"] === etag;
    requested.push(`${request.url}${unchanged ? " unchanged" : ""}`);
    if (etag) response.setHeader("etag", etag);
    response.statusCode = body === undefined ? 404 : unchanged ? 304 : 200;
    response.end(unchanged ? undefined : body);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("No port");
  return { url: `http://127.0.0.1:${address.port}/feed/index.json`, requested };
}
async function directory(context: TestContext) {
  const path = await mkdtemp(join(tmpdir(), "catalog-feed-"));
  context.onTestFinished(() => rm(path, { recursive: true, force: true }));
  return path;
}

test("quitting Home ends a stalled catalog read without replacing the last complete index", async (context) => {
  const stalled = Promise.withResolvers<void>();
  let reads = 0;
  const server = createServer((_, response) => {
    if (++reads === 1) return void response.end(indexOf(1));
    response.write('{"version":1,');
    stalled.resolve();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.onTestFinished(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No port");
  const stopping = new AbortController();
  const feed = new CatalogFeed({
    url: `http://127.0.0.1:${address.port}/index.json`,
    signal: stopping.signal,
  });
  await feed.read();
  const reading = feed.read();
  await stalled.promise;
  stopping.abort();
  await expect(reading).rejects.toThrow("could not be read");
  expect(await feed.kept()).toMatchObject({ epoch: 1 });
});

test("takes a document only below the index and exactly as the index lists it", async (context) => {
  const served = {
    "/feed/apps/listed.json": document("@demo/listed"),
    "/feed/apps/changed.json": document("@demo/changed"),
    // The document and its package.json agree with each other but not with the index.
    "/feed/apps/replaced.json": document("@other/replaced"),
    "/feed/apps/renamed.json": document("@demo/renamed", "@other/renamed"),
    "/secret.json": document("@demo/escape"),
  };
  const { url, requested } = await site(context, served);
  const feed = new CatalogFeed({ url });
  const listed = entry("listed", "apps/listed.json", sha256(served["/feed/apps/listed.json"]));
  expect(await feed.document(listed)).toEqual(JSON.parse(served["/feed/apps/listed.json"]));
  const secret = sha256(served["/secret.json"]);
  for (const refused of [
    entry("changed", "apps/changed.json", sha256("another")),
    entry("replaced", "apps/replaced.json", sha256(served["/feed/apps/replaced.json"])),
    entry("renamed", "apps/renamed.json", sha256(served["/feed/apps/renamed.json"])),
    entry("absent", "apps/absent.json", sha256("absent")),
    entry("up", "../secret.json", secret, "@demo/escape"),
    entry("absolute", "/secret.json", secret, "@demo/escape"),
    entry("away", "https://example.invalid/secret.json", secret, "@demo/escape"),
    entry("encoded", "apps/%2e%2e/%2e%2e/secret.json", secret, "@demo/escape"),
  ])
    await expect(feed.document(refused), refused.id).rejects.toThrow();
  expect(requested).not.toContain("/secret.json");
});

test("takes an index only signed by a pinned key and never an older one, across a restart", async (context) => {
  const key = testKey();
  const files: Record<string, string> = {};
  const publish = (index: string, by = key) => {
    files["/feed/index.json"] = index;
    files["/feed/index.json.sig"] = new TextDecoder().decode(
      by.sign(new Map([["index.json", new TextEncoder().encode(index)]])).get("index.json.sig"),
    );
  };
  const { url, requested } = await site(context, files);
  const kept = await directory(context);
  const feed = () => new CatalogFeed({ url, directory: kept, keys: key.keys });

  files["/feed/index.json"] = indexOf(5);
  await expect(feed().read()).rejects.toThrow("index.json.sig could not be read");
  publish(indexOf(5), testKey());
  await expect(feed().read()).rejects.toThrow("not signed by Opensteer");
  expect(await feed().kept()).toBeUndefined();

  publish(indexOf(5));
  const first = feed();
  expect(await first.read()).toMatchObject({ epoch: 5 });
  // Nothing new costs one conditional request, here and after a restart.
  requested.length = 0;
  expect(await first.read()).toMatchObject({ epoch: 5 });
  const restarted = feed();
  expect(await restarted.kept()).toMatchObject({ epoch: 5 });
  expect(await restarted.read()).toMatchObject({ epoch: 5 });
  expect(requested).toEqual(["/feed/index.json unchanged", "/feed/index.json unchanged"]);

  // An older index, or another of the same epoch, is refused however well it is signed.
  for (const older of [indexOf(4), indexOf(5, [entry("a", "apps/a.json", sha256("a"))])]) {
    publish(older);
    await expect(feed().read()).rejects.toThrow("older than the last one read");
  }
  publish(indexOf(6));
  expect(await feed().read()).toMatchObject({ epoch: 6 });

  // A kept index somebody changed on disk is not one this feed would take.
  const file = join(kept, "index.json");
  const text = await readFile(file, "utf8");
  expect(text).toContain('epoch\\":6');
  await writeFile(file, text.replace('epoch\\":6', 'epoch\\":9'));
  expect(await feed().kept()).toBeUndefined();
});

test("takes no index older than the plugins the Host carries, kept or served", async (context) => {
  const key = testKey();
  const files: Record<string, string> = {};
  const publish = (epoch: number) => {
    const index = indexOf(epoch);
    files["/feed/index.json"] = index;
    files["/feed/index.json.sig"] = new TextDecoder().decode(
      key.sign(new Map([["index.json", new TextEncoder().encode(index)]])).get("index.json.sig"),
    );
  };
  const { url } = await site(context, files);
  const kept = await directory(context);
  const feed = (minimumEpoch: number) =>
    new CatalogFeed({ url, directory: kept, keys: key.keys, minimumEpoch });

  // A new Home has read none, so nothing but the Host itself says this one is old.
  publish(5);
  await expect(feed(6).read()).rejects.toThrow("older than this Opensteer");
  expect(await feed(6).kept()).toBeUndefined();
  expect(await feed(5).read()).toMatchObject({ epoch: 5 });
  // Nor does a newer Host go on with one an earlier Host kept.
  expect(await feed(6).kept()).toBeUndefined();
  // A newer index is taken, whatever it withdraws.
  publish(7);
  expect(await feed(6).read()).toMatchObject({ epoch: 7 });
});

test("reads an unsigned index only on loopback, where the Host was told to", async (context) => {
  const { url } = await site(context, { "/feed/index.json": indexOf(1) });
  // The epoch is its signer's word, so there is none to hold it to.
  expect(await new CatalogFeed({ url, minimumEpoch: 9 }).read()).toMatchObject({ epoch: 1 });
  // Any other address needs a pinned key's signature.
  const pinned = new CatalogFeed({ url: "https://catalog.example.invalid/index.json" });
  await expect(pinned.read()).rejects.toThrow();
  await expect(new CatalogFeed({ url, keys: [] }).read()).rejects.toThrow("index.json.sig");
});
