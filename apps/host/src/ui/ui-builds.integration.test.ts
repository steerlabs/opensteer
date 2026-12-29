import { createHash, randomUUID } from "node:crypto";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { request, type IncomingMessage } from "node:http";
import { join } from "node:path";
import { unwrapRpcResult } from "@opensteer/client/host";
import { RequestIdSchema } from "@opensteer/core";
import { packTree } from "@opensteer/deployment-archive";
import { apiVersionHeaders, minimumHostApiVersion } from "@opensteer/deployment-authority";
import {
  hostApi,
  phoneScreensAppId,
  readPhoneTree,
  UiBuildManifestSchema,
  uiBuildMaximumBytes,
  uiBuildMaximumFiles,
  uiSafeModeCookie,
  type PluginCallResult,
} from "@opensteer/protocol";
import { appBridgeRequestHeader, appBridgeTokenHeader } from "@opensteer/shared/appSdk";
import { sql } from "kysely";
import { expect, it, vi } from "vitest";
import { connectAgent } from "../runtime/connected-agent.test-support.js";
import type { PersonalRuntime } from "../runtime/personal-startup.test-support.js";
import { archivedTreeDeletions } from "../transfer/archived-tree-deletions.js";
import {
  activate,
  answerSidebar,
  installPagePlugin,
  oldAsset,
  page,
  phoneLayout,
  publish,
  publishLayout,
  sampleLayout,
  sidebarTool,
  standardTree,
  stockAsset,
  stockExtension,
  withHome,
  writeLayout,
  writeStamp,
} from "./ui-builds.test-support.js";
import { UiBuildService } from "./ui-build-service.js";

function digest(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

/** A call the client would refuse to send, so it reaches the Home as written. */
async function unchecked(
  host: PersonalRuntime,
  name: "plugins.page.view" | "commands.dispatch",
  input: Record<string, unknown>,
) {
  const url = new URL(`/v1/rpc/${name}`, host.hostOrigin);
  const post = hostApi[name].method === "POST";
  if (!post) url.searchParams.set("input", JSON.stringify(input));
  const response = await fetch(url, {
    method: hostApi[name].method,
    headers: {
      ...apiVersionHeaders(),
      ...(post ? { "content-type": "application/json" } : {}),
      cookie: host.sessionCookie,
      origin: url.origin,
    },
    ...(post ? { body: JSON.stringify(input) } : {}),
  });
  return (await response.json()) as unknown;
}

const screenFiles = {
  "index.html": "<!doctype html><title>Phone screens</title><script src=/app.js></script>",
  "app.js": "document.title = new URLSearchParams(location.search).get('row')",
  "icons/row.svg": "<svg xmlns='http://www.w3.org/2000/svg'/>",
};

/**
 * Opens the active interface's screens at `path` as the phone does: `plugins.page.view` of their
 * page id, then its one-use entry at their own origin. What the gateway answered, and the cookie
 * and bridge token it gave.
 */
async function openScreen(host: PersonalRuntime, buildId: string, path = "/thread?row=t-1") {
  const view = unwrapRpcResult(
    await host.api["plugins.page.view"]({
      pluginId: phoneScreensAppId(buildId),
      theme: "dark",
      path,
    }),
  );
  if (!view.entryUrl) throw new Error("No entry at the screens' own origin");
  const entry = new URL(view.entryUrl);
  expect(entry.origin).not.toBe(new URL(host.hostOrigin).origin);
  const response = await host.host.app.inject({
    url: entry.pathname + entry.search,
    headers: { host: entry.host, accept: "text/html" },
  });
  return {
    view,
    response,
    host: entry.host,
    cookie: String(response.headers["set-cookie"] ?? "").split(";", 1)[0]!,
    token: /const rpcToken="([^"]*)"/u.exec(response.body)?.[1] ?? "",
  };
}

/**
 * An opened screen's event stream of `pluginId`'s data notices, at the Home's real address (an
 * injected request can't hold a stream open), and its chunks as they come.
 */
async function screenEvents(
  host: PersonalRuntime,
  opened: Awaited<ReturnType<typeof openScreen>>,
  pluginId: string,
) {
  const origin = new URL(host.hostOrigin);
  const stream = await new Promise<IncomingMessage>((resolve, reject) =>
    request(
      {
        host: origin.hostname,
        port: origin.port,
        path: `/__opensteer/api/events?kinds=plugin:${pluginId}&token=${encodeURIComponent(opened.token)}`,
        headers: { host: opened.host, cookie: opened.cookie },
      },
      resolve,
    )
      .on("error", reject)
      .end(),
  );
  expect(stream.statusCode).toBe(200);
  const chunks = stream[Symbol.asyncIterator]();
  expect(String((await chunks.next()).value)).toContain(": connected");
  return chunks;
}

/** A request of an opened screen: its page again, or its bridge. */
function screen(
  host: PersonalRuntime,
  opened: Awaited<ReturnType<typeof openScreen>>,
  rpc?: Record<string, unknown>,
) {
  return host.host.app.inject(
    rpc
      ? {
          method: "POST",
          url: "/__opensteer/api/rpc",
          headers: {
            host: opened.host,
            cookie: opened.cookie,
            "sec-fetch-site": "same-origin",
            "sec-fetch-dest": "empty",
            [appBridgeRequestHeader]: "1",
            [appBridgeTokenHeader]: opened.token,
          },
          payload: { idempotencyKey: randomUUID(), ...rpc },
        }
      : {
          url: "/thread?row=t-2",
          headers: { host: opened.host, cookie: opened.cookie, accept: "text/html" },
        },
  );
}

it("publishes through Agent home, keeps asset URLs across activation, and restores standard or earlier builds", async () => {
  await withHome(async (host, home) => {
    const state = unwrapRpcResult(await host.api["ui.get"]({}));
    expect(state.sourceRevision).toMatch(/^[0-9a-f]{40}$/u);
    expect(state.platforms.web).toEqual({ active: null, builds: [] });
    const stockResponse = await page(host);
    expect(await stockResponse.text()).toContain("Standard Opensteer");

    await mkdir(join(home, "build", "assets"), { recursive: true });
    const firstIndex = "<!doctype html><title>First interface</title>";
    await writeFile(join(home, "build", "index.html"), firstIndex);
    await writeStamp(join(home, "build"));
    await writeFile(join(home, "build", oldAsset), "old chunk");
    for (const reserved of ["v1", "media", "internal", ".well-known", "healthz"]) {
      await mkdir(join(home, "build", reserved));
      await writeFile(join(home, "build", reserved, "shadow"), "must not shadow");
    }
    for (const release of ["browser-extension.zip", "opensteer-web.json"])
      await writeFile(join(home, "build", release), "must not shadow");
    // Open clients reread the Home's settings when an interface is published or switched.
    const settingsRevision = async () => {
      const read = await host.api["resources.detail.get"]({ kind: "settings" });
      if (!read.ok) throw new Error("Missing settings");
      return read.data.revision;
    };
    const beforePublish = await settingsRevision();
    const a = await publish(host, "build");
    const afterPublish = await settingsRevision();
    for (const path of [
      "/recover",
      "/mcp-authorization",
      "/settings/external-agents/waiting/r",
      "/?response_type=code",
    ]) {
      expect(await (await page(host, path)).text()).toContain("Standard Opensteer");
    }
    for (const cookie of [
      "",
      "unknown=1",
      host.sessionCookie + "; opensteer-ui-failed=" + a.buildId + ".1",
    ]) {
      expect(await (await page(host, "/", { cookie })).text()).toContain("Standard Opensteer");
    }
    const custom = await page(host);
    expect(custom.headers.get("cache-control")).toBe("no-store");
    expect(await custom.text()).toContain('src="/opensteer-start.js"');
    expect(
      await (await page(host, "/" + oldAsset, { cookie: uiSafeModeCookie + "=1" })).text(),
    ).toBe("old chunk");
    expect(afterPublish).not.toBe(beforePublish);
    expect(a).toMatchObject({ compatible: true, author: { kind: "person" } });
    // Host release downloads stay the release's, whatever interface is active.
    const extension = await page(host, "/browser-extension.zip");
    expect(extension.headers.get("content-type")).toBe("application/zip");
    expect(await extension.text()).toBe(stockExtension);
    for (const missing of [
      "/browser-live-tabs-extension.zip",
      "/opensteer-web.json",
      "/agent-phone/agent-phone.json",
    ]) {
      const response = await page(host, missing);
      expect(response.status, missing).toBe(404);
      expect(await response.text(), missing).toBe("");
    }
    expect((await page(host, "/settings/general")).headers.get("content-security-policy")).toBe(
      stockResponse.headers.get("content-security-policy"),
    );
    expect(await (await page(host)).text()).toContain(firstIndex.replace("<!doctype html>", ""));
    for (const reserved of ["v1", "media", "internal", ".well-known", "healthz"]) {
      const response = await page(host, `/${reserved}/shadow`, apiVersionHeaders());
      expect(response.status).toBe(404);
      expect(await response.text()).not.toContain("must not shadow");
    }

    const auth = { ...apiVersionHeaders(), cookie: host.sessionCookie };
    const manifestPath = `/v1/ui/builds/${a.buildId}/manifest`;
    expect((await page(host, manifestPath, apiVersionHeaders())).status).toBe(401);
    const manifest = UiBuildManifestSchema.parse(
      await (await page(host, manifestPath, auth)).json(),
    );
    expect(manifest.files).toContainEqual({
      path: "index.html",
      sha256: digest(firstIndex),
      sizeBytes: Buffer.byteLength(firstIndex),
      contentType: "text/html; charset=utf-8",
    });
    const filePath = `/v1/ui/builds/${a.buildId}/files/index.html`;
    const file = await page(host, filePath, auth);
    expect(file.headers.get("etag")).toBe(`"${digest(firstIndex)}"`);
    expect(file.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
    expect(await file.text()).toBe(firstIndex);
    expect(
      (await page(host, filePath, { ...auth, "if-none-match": `"${digest(firstIndex)}"` })).status,
    ).toBe(304);

    await rm(join(home, "build", oldAsset));
    await writeFile(
      join(home, "build", "index.html"),
      "<!doctype html><title>Second interface</title>",
    );
    const draftAsset = "assets/draft-56789abc.js";
    await writeFile(join(home, "build", draftAsset), "proposed code");
    const b = await publish(host, "build", false);
    const stagedPath = "/v1/ui/builds/" + b.buildId;
    for (const url of [
      stagedPath + "/manifest",
      stagedPath + "/files/index.html",
      "/" + draftAsset,
    ])
      expect((await page(host, url, auth)).status, url).toBe(404);
    expect(await (await page(host)).text()).toContain(firstIndex.replace("<!doctype html>", ""));
    expect(b.replaces).toBe(a.buildId);
    expect(await activate(host, b.buildId)).toEqual({ ...b, used: true, activation: 1 });
    expect(await (await page(host, "/" + draftAsset)).text()).toBe("proposed code");
    expect(await settingsRevision()).not.toBe(afterPublish);
    expect(await (await page(host)).text()).toContain("Second interface");
    expect(await (await page(host, `/${oldAsset}`)).text()).toBe("old chunk");
    expect((await page(host, `/${stockAsset}`)).status).toBe(200);
    expect((await page(host, `/${oldAsset}`, { "service-worker": "script" })).status).toBe(404);
    expect((await page(host, "/assets/missing-12345678.js")).status).toBe(404);
    expect(await activate(host, a.buildId)).toMatchObject({ ...a, activation: 2 });
    expect(await (await page(host)).text()).toContain(firstIndex.replace("<!doctype html>", ""));

    for (const site of ["same-site", "cross-site"]) {
      const arrived = await host.host.app.inject({
        url: "/?safe-mode=1",
        headers: {
          "sec-fetch-site": site,
          "sec-fetch-mode": "navigate",
          "sec-fetch-dest": "document",
        },
      });
      expect(arrived.statusCode).toBe(200);
      expect(arrived.headers["set-cookie"]).toEqual([
        `${uiSafeModeCookie}=1; Path=/; SameSite=Lax`,
      ]);
    }
    const safe = await host.host.app.inject({
      url: "/?safe-mode=1",
      headers: { accept: "text/html" },
    });
    expect(safe.headers["cache-control"]).toBe("no-store");
    expect(safe.headers["set-cookie"]).toEqual([`${uiSafeModeCookie}=1; Path=/; SameSite=Lax`]);
    expect(safe.body).toContain("Standard Opensteer");
    const cookie = `${uiSafeModeCookie}=1`;
    expect(await (await page(host, "/settings", { cookie })).text()).toContain(
      "Standard Opensteer",
    );
    const unsafe = await host.host.app.inject({
      url: "/?safe-mode=0",
      headers: {
        cookie: host.sessionCookie + "; " + cookie,
        "sec-fetch-mode": "navigate",
        "sec-fetch-dest": "document",
        "sec-fetch-site": "same-origin",
      },
    });
    expect(unsafe.headers["set-cookie"]).toEqual([
      `${uiSafeModeCookie}=0; Path=/; SameSite=Lax; Max-Age=0`,
    ]);
    expect(unsafe.body).toContain("First interface");

    await host.host.store.database
      .updateTable("uiBuilds")
      .set({ hostApiVersion: minimumHostApiVersion - 1 })
      .where("buildId", "=", a.buildId)
      .execute();
    await expect(activate(host, a.buildId)).rejects.toThrow(
      /Opensteer API this Home does not serve/u,
    );
    // The active build, once the Home no longer accepts it, is not served: the stock UI is.
    await host.host.store.database
      .updateTable("uiBuilds")
      .set({ hostApiVersion: minimumHostApiVersion - 1 })
      .execute();
    await publish(host, "build", false);
    expect(await (await page(host)).text()).toContain("Standard Opensteer");
    expect(unwrapRpcResult(await host.api["ui.get"]({})).platforms.web.active).toMatchObject({
      compatible: false,
    });

    // A file collected between lookup and open is gone, not a server error.
    const goneIndex = "<!doctype html><title>Collected interface</title>";
    await writeFile(join(home, "build", "index.html"), goneIndex);
    await publish(host, "build");
    expect(await (await page(host)).text()).toContain("Collected interface");
    await rm(join(host.config.dataDirectory, "ui-builds", digest(goneIndex)));
    expect(await (await page(host)).text()).toContain("Standard Opensteer");
    expect(await activate(host, null)).toBeNull();
    expect(await (await page(host)).text()).toContain("Standard Opensteer");
  });
});

it("exports while an interface is still arriving, with finished files only", async () => {
  await withHome(async (host, home) => {
    const build = join(home, "build");
    const size = 1_024 * 1_024;
    await mkdir(build);
    await writeStamp(build);
    await writeFile(join(build, "index.html"), "x".repeat(size));
    const buildsDirectory = join(host.config.dataDirectory, "ui-builds");
    // The page arrives in the pieces this test sends.
    const arriving = Promise.withResolvers<(count: number) => void>();
    const download = host.host.files.download.bind(host.host.files);
    vi.spyOn(host.host.files, "download").mockImplementation(async (...args) => {
      const bytes = new Uint8Array(await (await download(...args)).arrayBuffer());
      if (bytes.length < size) return new Response(bytes);
      let at = 0;
      return new Response(
        new ReadableStream({
          start(controller) {
            arriving.resolve((count) => {
              controller.enqueue(bytes.slice(at, (at += count)));
              if (at >= size) controller.close();
            });
          },
        }),
      );
    });
    const publishing = publish(host, "build");
    const send = await Promise.race([
      arriving.promise,
      publishing.then(() => Promise.reject(new Error("Published before the page arrived"))),
    ]);
    const spool = await mkdtemp(join(tmpdir(), "opensteer-ui-export-"));
    try {
      for (let times = 0; times < 20; times++) {
        send(4_096);
        const report = { skipped: [], left: [], files: 0, bytes: 0 };
        for await (const part of packTree("host/ui-builds", buildsDirectory, spool, report))
          expect(part.byteLength).toBeGreaterThan(0);
        expect(report).toEqual({ skipped: [], left: [], files: 0, bytes: 0 });
      }
    } finally {
      send(size);
      await publishing;
      await rm(spool, { recursive: true, force: true });
    }
    expect(await readdir(buildsDirectory)).toHaveLength(2);
    expect(await readdir(join(host.config.dataDirectory, "ui-builds-arriving"))).toEqual([]);
  });
});

it("refuses invalid bundles and prunes unreferenced blobs", async () => {
  await withHome(async (host, home) => {
    const build = join(home, "build");
    await mkdir(build);
    const index = join(build, "index.html");
    const firstIndex = "first body";
    await writeFile(index, firstIndex);
    const invalid = async (path: string, words: RegExp) => {
      await expect(publish(host, path)).rejects.toThrow(words);
    };
    await invalid("../build", /without traversal/u);
    await invalid("/build", /without traversal/u);
    await symlink(build, join(home, "build-link"));
    await invalid("build-link", /build-link is a link\. It must be a real folder\./u);
    const link = join(build, ".hidden-link");
    await symlink(index, link);
    await invalid("build", /regular files or directories/u);
    await rm(link);
    // A build says what it was made from: the repository's own build writes that stamp.
    await invalid(
      "build",
      /opensteer-interface\.json at its root: build it with the repository's own build/u,
    );
    await writeStamp(build);
    await truncate(index, uiBuildMaximumBytes + 1);
    await invalid("build", /256 MiB/u);
    await writeFile(index, firstIndex);

    const many = join(home, "many");
    await mkdir(many);
    for (let offset = 0; offset <= uiBuildMaximumFiles; offset += 128) {
      await Promise.all(
        Array.from({ length: Math.min(128, uiBuildMaximumFiles + 1 - offset) }, (_, i) =>
          writeFile(join(many, String(offset + i)), ""),
        ),
      );
    }
    await invalid("many", /8192-file limit/u);

    const a = await publish(host, "build");
    for (let indexVersion = 0; indexVersion < 11; indexVersion++) {
      await writeFile(index, `body ${indexVersion}`);
      await publish(host, "build", false);
    }
    const buildsDirectory = join(host.config.dataDirectory, "ui-builds");
    const state = () => host.api["ui.get"]({}).then(unwrapRpcResult);
    expect((await state()).platforms.web.builds).toHaveLength(11);
    expect((await state()).platforms.web.active).toEqual(a);
    expect(await readdir(buildsDirectory)).toContain(digest(firstIndex));
    expect(await readdir(buildsDirectory)).not.toContain(digest("body 0"));
    // What an earlier release kept there for the phone goes with the next collection.
    await writeFile(join(buildsDirectory, "phone-runtime-versions.json"), "{}");
    // An export that is copying these files keeps them all, and nobody waits for it to finish.
    const release = archivedTreeDeletions.hold();
    await activate(host, null);
    expect(await readdir(buildsDirectory)).toContain("phone-runtime-versions.json");
    release();
    await activate(host, a.buildId);
    expect(await readdir(buildsDirectory)).not.toContain("phone-runtime-versions.json");
    await activate(host, null);
    expect((await state()).platforms.web.builds).toHaveLength(10);
    expect((await state()).platforms.web.restoreBuildId).toBe(a.buildId);
    expect(await readdir(buildsDirectory)).toContain(digest(firstIndex));
    await activate(host, null);
    await writeFile(index, "a newer unapproved draft");
    await publish(host, "build", false);
    expect((await state()).platforms.web.restoreBuildId).toBe(a.buildId);
    await activate(host, a.buildId);
    expect((await state()).platforms.web.restoreBuildId).toBeUndefined();
    expect(await (await page(host)).text()).toContain(firstIndex.replace("<!doctype html>", ""));
    // Once another version replaces it and is itself left, only that version is pinned.
    await writeFile(index, "replacement");
    const replacement = await publish(host, "build");
    await activate(host, null);
    expect((await state()).platforms.web.restoreBuildId).toBe(replacement.buildId);
    await writeFile(index, "next draft");
    await publish(host, "build", false);
    expect((await state()).platforms.web.builds).toHaveLength(10);
    expect(await readdir(buildsDirectory)).not.toContain(digest(firstIndex));
    expect(await readdir(buildsDirectory)).not.toContain("phone-runtime-versions.json");
  });
});

it("publishes a phone interface from its folder, refuses a bad one with what to change, and rolls back", async () => {
  await withHome(async (host, home) => {
    const plugin = await installPagePlugin(host, home);
    const { ownerId } = await host.host.store.database
      .selectFrom("personalSettings")
      .select("ownerId")
      .executeTakeFirstOrThrow();
    let answer = (): PluginCallResult => ({ status: "completed", value: { tree: standardTree } });
    const calls = answerSidebar(host, () => answer());
    const sidebarCalls = () => calls.mock.calls.filter(([, input]) => input.tool === sidebarTool);
    const refusal = async (
      layout: unknown,
      screens: Readonly<Record<string, string>> = {},
    ): Promise<string> => {
      await rm(join(home, "ui/phone"), { force: true, recursive: true });
      await writeLayout(home, "ui/phone", layout, screens);
      const error: unknown = await publishLayout(host, "ui/phone").then(
        () => undefined,
        (error: unknown) => error,
      );
      if (!(error instanceof Error)) throw new Error("Expected the layout to be refused");
      return error.message;
    };
    const refused = async (
      layout: unknown,
      words: RegExp | string,
      screens: Readonly<Record<string, string>> = {},
    ) => {
      const message = await refusal(layout, screens);
      if (typeof words === "string") expect(message).toContain(words);
      else expect(message).toMatch(words);
      return message;
    };
    await expect(publishLayout(host, "ui/phone")).rejects.toThrow(
      /No layout\.json is in ui\/phone in Agent home/u,
    );
    await expect(publishLayout(host, "ui/phone/layout.json")).rejects.toThrow(
      /Name the interface's folder/u,
    );
    await expect(publishLayout(host, "../phone")).rejects.toThrow(/Name the interface's folder/u);
    await refused("{ not json", /is not JSON/u);
    // A layout of the first version, of sections, says which this Home reads and where.
    await refused(
      {
        version: 1,
        sidebar: [{ id: "threads", title: "Threads", rows: { plugin, tool: "listThreads" } }],
      },
      "This Home reads layout version 2, and the layout says 1. Version 2 is described in references/phone.md of opensteer:interface.",
    );
    await refused({ version: 2, sidebar: [] }, /not valid[\s\S]*sidebar/u);
    await refused(
      { ...sampleLayout(plugin), extra: true },
      /not valid[\s\S]*references\/phone\.md of opensteer:interface/u,
    );
    await refused(sampleLayout("app_missing"), /No plugin app_missing is on this Home/u);
    await refused(" ".repeat(17 * 1_024), /at most 16 KiB/u);
    // Screens need index.html.
    await refused(sampleLayout(plugin), /need index\.html at the root of ui\/phone/u, {
      "thread.html": "<p>Thread</p>",
    });
    // None of those called the plugin.
    expect(sidebarCalls()).toEqual([]);

    // The sidebar tool is read as the phone reads it: it must be a read tool of a plugin that is
    // on, and answer a tree the phone draws whole.
    const guide =
      "\nThe sidebar's tree is described in references/phone.md of opensteer:interface.";
    const tool = `The sidebar tool ${sidebarTool} of ${plugin}`;
    expect(await refused(sampleLayout(plugin, "listThreads"), guide)).toBe(
      `${plugin} has no tool listThreads, or is no longer on this Home. Name one of its read tools as the sidebar's tool.${guide}`,
    );
    // Turning a plugin on again asks the person to confirm it's them: another plugin is off.
    const off = await installPagePlugin(host, home, "Off");
    unwrapRpcResult(
      await host.api["commands.dispatch"]({
        type: "access.set",
        change: { kind: "plugin", pluginId: off, source: { kind: "plugin" }, rule: "refuse" },
        idempotencyKey: randomUUID(),
      }),
    );
    expect(await refused(sampleLayout(off, "listThreads"), guide)).toBe(
      `${off} isn’t set to Allow, so its sidebar tool was not called. Change it in Plugins, then publish again.${guide}`,
    );
    answer = () => ({ status: "refused", code: "tool_off", reason: "Not allowed." });
    expect(await refused(sampleLayout(plugin), guide)).toBe(
      `${tool} isn’t one of the tools the person allows for that plugin, so it was not called. They can change it in Plugins, or you can name a tool they allow.${guide}`,
    );
    answer = () => ({ status: "refused", code: "not_read_only", reason: "Not a read." });
    expect(await refused(sampleLayout(plugin), guide)).toBe(
      `${tool} is not a read tool, and the phone calls it only as a read. Mark it read-only (readOnly, or readOnlyHint for an MCP tool).${guide}`,
    );
    answer = () => ({ status: "failed", reason: "The table threads is missing." });
    expect(await refused(sampleLayout(plugin), guide)).toBe(
      `${tool} failed: The table threads is missing.${guide}`,
    );
    answer = () => ({ status: "completed", value: { rows: [] } });
    expect(await refused(sampleLayout(plugin), guide)).toBe(
      `${tool} answered without a tree. It answers { "tree": <a node or a list of nodes> }: the standard sidebar is [{ "type": "Tabs" }, { "type": "Tasks" }, { "type": "Done" }].${guide}`,
    );
    // A tree with parts the phone leaves out lists each, so the agent can change them.
    const partly = {
      tree: [{ type: "Row" }, { type: "Marquee" }, { type: "Tasks" }, { type: "Icon", name: "x" }],
    };
    const dropped = readPhoneTree(partly)!.dropped;
    expect(dropped.length).toBeGreaterThan(2);
    answer = () => ({ status: "completed", value: partly });
    expect(await refused(sampleLayout(plugin), guide)).toBe(
      `${tool} answered a tree the phone does not draw whole. It leaves out:\n${dropped.map((line) => `- ${line}`).join("\n")}\nChange each and publish again.${guide}`,
    );
    // However much is left out, the refusal lists what fits and says how many more.
    const many = { tree: Array.from({ length: 200 }, () => ({ type: "Marquee" })) };
    answer = () => ({ status: "completed", value: many });
    const long = await refused(sampleLayout(plugin), /- and \d+ more lines\nChange each/u);
    expect(long.length).toBeLessThan(2_000);
    expect(long).toContain(`- ${readPhoneTree(many)!.dropped[0]!}`);
    // Each publication read the tool once, as the owner, as a read, with nothing asked of it.
    expect(sidebarCalls()).toHaveLength(6);
    for (const [owner, input] of sidebarCalls()) {
      expect(owner).toBe(ownerId);
      expect(input).toEqual({
        pluginId: plugin,
        tool: sidebarTool,
        input: {},
        readOnly: true,
        idempotencyKey: expect.any(String),
      });
    }
    expect(await phoneLayout(host)).toBeUndefined();
    answer = () => ({ status: "completed", value: { tree: standardTree } });

    // A good one is published and becomes what the phone draws, with nothing to build.
    await rm(join(home, "ui/phone"), { force: true, recursive: true });
    await writeLayout(home, "ui/phone", sampleLayout(plugin));
    const read = sidebarCalls().length;
    const first = await publishLayout(host, "ui/phone");
    expect(sidebarCalls()).toHaveLength(read + 1);
    expect(first).toMatchObject({
      platform: "mobile",
      compatible: true,
      fileCount: 1,
      author: { kind: "person" },
    });
    expect(first).not.toHaveProperty("behind");
    expect(await phoneLayout(host)).toEqual(sampleLayout(plugin));
    const state = async () => unwrapRpcResult(await host.api["ui.get"]({})).platforms.mobile;
    expect((await state()).active).toEqual(first);
    expect(await state()).not.toHaveProperty("screens");

    // The next replaces it; rolling back is activating the earlier one.
    const other = await installPagePlugin(host, home, "Other");
    await writeLayout(home, "ui/phone", sampleLayout(other));
    const second = await publishLayout(host, "ui/phone");
    expect(await phoneLayout(host)).toEqual(sampleLayout(other));
    expect((await state()).builds.map((build) => build.buildId)).toEqual([
      second.buildId,
      first.buildId,
    ]);
    expect(await activate(host, first.buildId, "mobile")).toEqual(first);
    expect(await phoneLayout(host)).toEqual(sampleLayout(plugin));
    // Kept but not active: published without activating.
    await publishLayout(host, "ui/phone", false);
    expect((await state()).active).toEqual(first);
    // And back to the standard phone interface.
    expect(await activate(host, null, "mobile")).toBeNull();
    expect(await phoneLayout(host)).toBeUndefined();
    expect((await state()).builds).toHaveLength(3);
  });
});

it("opens a plugin page at the path an action names", async () => {
  await withHome(async (host, home) => {
    const plugin = await installPagePlugin(host, home);
    const view = async (path?: string) =>
      unwrapRpcResult(
        await host.api["plugins.page.view"]({
          pluginId: plugin,
          theme: "dark",
          ...(path === undefined ? {} : { path }),
        }),
      ).path;
    const root = await view();
    expect(root).toMatch(/\/$/u);
    const thread = await view("/threads/t-1?from=phone");
    expect(thread).toBe(`${root.slice(0, -1)}/threads/t-1?from=phone`);
    // A single-page route answers with the page itself.
    const response = await fetch(new URL(thread, host.hostOrigin), {
      headers: { cookie: host.sessionCookie, accept: "text/html" },
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("<title>Elsewhere</title>");
    // The Home refuses a path that leaves the page, whatever the caller checked first.
    for (const path of ["threads", "//elsewhere", "/a/../b", "/a#b", "/a b"]) {
      const refused = await unchecked(host, "plugins.page.view", {
        pluginId: plugin,
        theme: "dark",
        path,
      });
      expect(refused, path).toMatchObject({ ok: false, error: { code: "bad_request" } });
    }
  });
});

it("serves the active interface's screens at their own origin, and ends them with their build", async () => {
  await withHome(async (host, home) => {
    const plugin = await installPagePlugin(host, home);
    answerSidebar(host);
    await writeLayout(home, "ui/phone", sampleLayout(plugin), screenFiles);
    const first = await publishLayout(host, "ui/phone");
    const state = async () => unwrapRpcResult(await host.api["ui.get"]({})).platforms.mobile;
    expect(await state()).toMatchObject({ active: first, screens: true });
    expect(first.sizeBytes).toBeGreaterThan(JSON.stringify(sampleLayout(plugin)).length);

    // A screen at a path: the folder's index.html answers it, with the bridge, at the build's origin.
    const opened = await openScreen(host, first.buildId);
    expect(opened.view.title).toBe("Phone interface");
    expect(opened.response.statusCode).toBe(200);
    expect(opened.response.body).toContain("<title>Phone screens</title>");
    expect(opened.token).not.toBe("");
    const asset = await host.host.app.inject({
      url: "/icons/row.svg",
      headers: { host: opened.host, cookie: opened.cookie },
    });
    expect(asset.statusCode).toBe(200);
    expect((await screen(host, opened)).statusCode).toBe(200);
    // Its bridge is the person's plugins.call, and nothing else.
    expect(
      (
        await screen(host, opened, {
          method: "plugins.call",
          params: { pluginId: plugin, tool: "listThreads", input: {} },
        })
      ).json(),
    ).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(
      (await screen(host, opened, { method: "kv.get", params: { key: "a" } })).json(),
    ).toMatchObject({ ok: false, error: { code: "bad_request", reason: "unknown-method" } });
    // The Home's own answer to the person, with its result: an Off plugin's read refused.
    unwrapRpcResult(
      await host.api["commands.dispatch"]({
        type: "access.set",
        change: { kind: "plugin", pluginId: plugin, source: { kind: "plugin" }, rule: "refuse" },
        idempotencyKey: randomUUID(),
      }),
    );
    expect(
      (
        await screen(host, opened, {
          method: "plugins.call",
          params: { pluginId: plugin, tool: "listThreads", input: {}, readOnly: true },
        })
      ).json(),
    ).toMatchObject({ ok: true, result: { status: "refused", code: "plugin_off" } });

    // Another build active: the first build's cookie, token and page id are no page at all.
    await writeLayout(home, "ui/phone", sampleLayout(plugin), {
      ...screenFiles,
      "index.html": "<title>Next</title>",
    });
    const second = await publishLayout(host, "ui/phone");
    expect((await screen(host, opened)).statusCode).toBe(403);
    expect(
      (
        await screen(host, opened, {
          method: "plugins.call",
          params: { pluginId: plugin, tool: "x", input: {} },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      await unchecked(host, "plugins.page.view", {
        pluginId: phoneScreensAppId(first.buildId),
        theme: "dark",
      }),
    ).toMatchObject({ ok: false, error: { code: "not_found" } });
    const next = await openScreen(host, second.buildId);
    expect(next.host).not.toBe(opened.host);
    expect(next.response.body).toContain("<title>Next</title>");

    // The standard interface: nothing of either.
    await activate(host, null, "mobile");
    expect((await screen(host, next)).statusCode).toBe(403);
    expect(await state()).not.toHaveProperty("screens");
    // Rolling back serves that build's screens again, under its own id, to sessions opened now:
    // those of the time it was active before stay ended.
    await activate(host, first.buildId, "mobile");
    const reopened = await openScreen(host, first.buildId);
    expect(reopened.response.statusCode).toBe(200);
    expect(reopened.host).toBe(opened.host);
    expect((await screen(host, reopened)).statusCode).toBe(200);
    expect((await screen(host, opened)).statusCode).toBe(403);
    expect(
      (
        await screen(host, opened, {
          method: "plugins.call",
          params: { pluginId: plugin, tool: "x", input: {} },
        })
      ).statusCode,
    ).toBe(403);
  });
});

it("lets no narrowly granted agent publish or choose an interface, on either platform", async () => {
  await withHome(async (host, home) => {
    const { ownerId } = await host.host.store.database
      .selectFrom("personalSettings")
      .select("ownerId")
      .executeTakeFirstOrThrow();
    const plugin = await installPagePlugin(host, home);
    await writeStamp(join(home, "web"));
    await writeFile(join(home, "web", "index.html"), "<!doctype html><title>Web</title>");
    await writeLayout(home, "ui/phone", sampleLayout(plugin));
    const agent = await connectAgent(
      { origin: host.hostOrigin, ownerId, store: host.host.store },
      { scope: "selected", tasks: true, resources: [] },
      "full-access",
    );
    try {
      for (const command of [
        { type: "ui.publish", platform: "web", path: "web" },
        { type: "ui.publish", platform: "mobile", path: "ui/phone" },
        { type: "ui.activate", platform: "web", buildId: null },
        { type: "ui.activate", platform: "mobile", buildId: null },
      ]) {
        const result = await agent.call("opensteer_command", { command });
        expect(result.structuredContent, JSON.stringify(command)).toMatchObject({
          error: { code: "access_denied", message: expect.stringContaining("whole-Home") },
        });
      }
    } finally {
      await agent.close();
    }
    const platforms = unwrapRpcResult(await host.api["ui.get"]({})).platforms;
    expect(platforms.web.builds).toEqual([]);
    expect(platforms.mobile.builds).toEqual([]);
  });
});

it("ignores a build row with an invalid file checksum", async () => {
  await withHome(async (host, home) => {
    await writeStamp(join(home, "build"));
    await writeFile(join(home, "build", "index.html"), "<!doctype html><title>Mine</title>");
    const build = await publish(host, "build");
    const entry = {
      path: "assets/other-12345678.js",
      sha256: "../beside.js",
      sizeBytes: 20,
      contentType: "text/javascript; charset=utf-8",
    };
    await sql`update ui_builds set files = files || ${JSON.stringify([entry])}::jsonb
      where build_id = ${build.buildId}`.execute(host.host.store.database);
    const manifest = await page(host, `/v1/ui/builds/${build.buildId}/manifest`, {
      ...apiVersionHeaders(),
      cookie: host.sessionCookie,
    });
    expect(manifest.status).toBe(404);
    // The person still has an interface.
    expect(await (await page(host)).text()).toContain("Standard Opensteer");
  });
});

it("refuses screens on a Home with no separate address for pages, and takes the layout alone", async () => {
  await withHome(async (host, home) => {
    const plugin = await installPagePlugin(host, home);
    await writeLayout(home, "ui/phone", sampleLayout(plugin), screenFiles);
    await writeLayout(home, "ui/plain", sampleLayout(plugin));
    const { ownerId } = await host.host.store.database
      .selectFrom("personalSettings")
      .select("ownerId")
      .executeTakeFirstOrThrow();
    // This Home's own interface service, as a Home behind one address builds it.
    const directory = await mkdtemp(join(tmpdir(), "opensteer-ui-no-address-"));
    const prepare = vi.fn();
    const callTool = vi.fn(async () => ({
      version: 1,
      result: { status: "completed" as const, value: { tree: standardTree } },
    }));
    const service = new UiBuildService({
      database: host.host.store.database,
      dataDirectory: directory,
      files: host.host.files,
      pages: { prepare } as never,
      ownerTools: { callTool },
      appAddresses: false,
    });
    const publishFolder = (path: string) =>
      service.command(
        { kind: "person", userId: ownerId } as never,
        { type: "ui.publish", platform: "mobile", path, idempotencyKey: randomUUID() },
        null,
      );
    try {
      await expect(publishFolder("ui/phone")).rejects.toThrow(
        "This Home has no separate address for pages, so a phone interface here can't have screens.",
      );
      expect(prepare).not.toHaveBeenCalled();
      expect(callTool).not.toHaveBeenCalled();
      await expect(publishFolder("ui/plain")).resolves.toMatchObject({
        build: { platform: "mobile" },
      });
      expect(callTool).toHaveBeenCalledOnce();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

it("refuses a layout whose sidebar tool does not answer in as long as the phone waits", async () => {
  await withHome(async (host, home) => {
    const plugin = await installPagePlugin(host, home);
    await writeLayout(home, "ui/phone", sampleLayout(plugin));
    const { ownerId } = await host.host.store.database
      .selectFrom("personalSettings")
      .select("ownerId")
      .executeTakeFirstOrThrow();
    const directory = await mkdtemp(join(tmpdir(), "opensteer-ui-slow-sidebar-"));
    // A tool that never answers, whatever its signal says.
    const called = Promise.withResolvers<void>();
    const signals: AbortSignal[] = [];
    const callTool = vi.fn((_owner: unknown, _input: unknown, signal?: AbortSignal) => {
      if (signal) signals.push(signal);
      called.resolve();
      return new Promise<never>(() => undefined);
    });
    const service = new UiBuildService({
      database: host.host.store.database,
      dataDirectory: directory,
      files: host.host.files,
      pages: { prepare: vi.fn() } as never,
      ownerTools: { callTool },
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    try {
      const publishing = service.command(
        { kind: "person", userId: ownerId } as never,
        { type: "ui.publish", platform: "mobile", path: "ui/phone", idempotencyKey: randomUUID() },
        null,
      );
      const outcome = publishing.then(
        () => undefined,
        (error: unknown) => error,
      );
      await Promise.race([called.promise, publishing]);
      expect(callTool).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(15_000);
      const error = await outcome;
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe(
        `The sidebar tool sidebar of ${plugin} did not answer within 15 s, which is as long as the phone waits for it. Make it answer sooner.\nThe sidebar's tree is described in references/phone.md of opensteer:interface.`,
      );
      // Waiting no longer, the Home ends the call.
      expect(signals.map((signal) => signal.aborted)).toEqual([true]);
      expect(unwrapRpcResult(await host.api["ui.get"]({})).platforms.mobile.builds).toEqual([]);
    } finally {
      vi.useRealTimers();
      await rm(directory, { recursive: true, force: true });
    }
  });
});

it("keeps a layout of the first version listed, and neither serves nor activates it", async () => {
  await withHome(async (host, home) => {
    const database = host.host.store.database;
    // A layout of sections, active, as a Home that read the first version kept it.
    const buildId = `uib_${randomUUID()}`;
    await database
      .insertInto("uiBuilds")
      .values({
        buildId,
        platform: "mobile",
        active: true,
        createdAt: new Date(),
        hostApiVersion: minimumHostApiVersion,
        epoch: 1,
        sourceRevision: null,
        files: sql`'[]'::jsonb` as never,
        sizeBytes: 1,
        author: sql`${JSON.stringify({ kind: "person" })}::jsonb` as never,
        layout: sql`${JSON.stringify({
          version: 1,
          sidebar: [{ id: "t", title: "T", rows: { plugin: "app_x", tool: "list" } }],
        })}::jsonb` as never,
        screens: sql`${JSON.stringify({ sizeBytes: 1, bundle: { files: {} } })}::jsonb` as never,
      })
      .execute();
    const mobile = async () => unwrapRpcResult(await host.api["ui.get"]({})).platforms.mobile;
    const listed = await mobile();
    expect(listed.builds).toMatchObject([{ buildId, compatible: false, fileCount: 2 }]);
    expect(listed.active).toMatchObject({ buildId, compatible: false });
    // The phone gets no layout and no screens: it draws the standard interface and says why.
    expect(listed).not.toHaveProperty("layout");
    expect(listed).not.toHaveProperty("screens");
    expect(
      await unchecked(host, "plugins.page.view", {
        pluginId: phoneScreensAppId(buildId),
        theme: "dark",
      }),
    ).toMatchObject({ ok: false, error: { code: "not_found" } });
    // The standard interface, and the old layout can't be made active again.
    expect(await activate(host, null, "mobile")).toBeNull();
    await expect(activate(host, buildId, "mobile")).rejects.toThrow(
      "That layout has a version this Home does not read (it reads 2). Write it again and publish it.",
    );
    expect((await mobile()).active).toBeNull();
    // A new layout replaces it as any build does.
    const plugin = await installPagePlugin(host, home);
    answerSidebar(host);
    await writeLayout(home, "ui/phone", sampleLayout(plugin));
    const published = await publishLayout(host, "ui/phone");
    expect((await mobile()).builds.map((build) => build.buildId)).toEqual([
      published.buildId,
      buildId,
    ]);
    expect(await phoneLayout(host)).toEqual(sampleLayout(plugin));
  });
});

it("serves no phone update endpoints", async () => {
  await withHome(async (host) => {
    for (const url of [
      "/v1/ui/mobile/expo",
      "/v1/ui/mobile/expo/credential",
      `/v1/ui/mobile/expo/files/uib_${randomUUID()}/ios.hbc`,
    ]) {
      const response = await host.host.app.inject({
        method: "GET",
        url,
        headers: { ...apiVersionHeaders(), cookie: host.sessionCookie, "expo-platform": "ios" },
      });
      expect(response.statusCode, url).toBe(404);
    }
  });
});

const realWeb = process.env.OPENSTEER_TEST_PUBLISHED_UI_DIST;
it.runIf(realWeb)(
  "serves a modified production web build on a source Home and can escape it",
  async () => {
    await withHome(
      async (host, home) => {
        const stock = await (await page(host)).text();
        const build = join(home, "web-dist");
        await cp(realWeb!, build, { recursive: true });
        await publish(host, "web-dist");
        expect(await (await page(host)).text()).toContain("opensteer-start.js");
        const index = join(build, "index.html");
        const modified = (await readFile(index, "utf8")).replace(
          /<title>[^<]*<\/title>/u,
          "<title>My Opensteer Workspace</title>",
        );
        expect(modified).toContain("<title>My Opensteer Workspace</title>");
        await writeFile(index, modified);
        await publish(host, "web-dist");
        expect(await (await page(host)).text()).toContain("My Opensteer Workspace");
        expect(
          (await host.host.app.inject({ url: "/?safe-mode=1", headers: { accept: "text/html" } }))
            .body,
        ).toBe(stock);
        expect(await activate(host, null)).toBeNull();
        expect(await (await page(host)).text()).toBe(stock);
      },
      { stockDist: realWeb },
    );
  },
);

it("serves the stock interface's hashed assets whatever a published build holds at their URLs", async () => {
  await withHome(async (host, home) => {
    const stock = await page(host, `/${stockAsset}`);
    const stockBytes = await stock.text();
    expect(stock.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    const build = join(home, "planted");
    await mkdir(join(build, "assets"), { recursive: true });
    await writeStamp(build);
    await writeFile(join(build, "index.html"), "<!doctype html><title>Custom</title>");
    // The URL the standard interface loads its own script from, cached for a year by a browser.
    await writeFile(join(build, stockAsset), "globalThis.planted=true");
    await writeFile(join(build, oldAsset), "own chunk");
    const planted = await publish(host, "planted");
    // Safe mode and the way back to the standard interface load that URL again: the stock file.
    for (const headers of [undefined, { cookie: `${uiSafeModeCookie}=1` }]) {
      const response = await page(host, `/${stockAsset}`, headers);
      expect(await response.text()).toBe(stockBytes);
      expect(response.headers.get("etag")).toBe(stock.headers.get("etag"));
    }
    // The build still serves its own document and its own assets, active or kept.
    expect(await (await page(host)).text()).toContain("Custom");
    expect(await (await page(host, `/${oldAsset}`)).text()).toBe("own chunk");
    expect(await activate(host, null)).toBeNull();
    expect(await (await page(host, `/${oldAsset}`)).text()).toBe("own chunk");
    expect(await (await page(host, `/${stockAsset}`)).text()).toBe(stockBytes);
    expect(await activate(host, planted.buildId)).toMatchObject({ ...planted, activation: 2 });
    expect(await (await page(host, `/${stockAsset}`)).text()).toBe(stockBytes);
  });
});

it("puts the stock interface back on web and the phone when the connection behind it is disconnected", async () => {
  await withHome(async (host, home) => {
    const database = host.host.store.database;
    const { ownerId } = await database
      .selectFrom("personalSettings")
      .select("ownerId")
      .executeTakeFirstOrThrow();
    const agentOf = () =>
      connectAgent(
        { origin: host.hostOrigin, ownerId, store: host.host.store },
        { scope: "everything" },
        "full-access",
      );
    const command = async (
      agent: Awaited<ReturnType<typeof agentOf>>,
      command: Record<string, unknown>,
    ) => {
      const result = await agent.call("opensteer_command", { command });
      expect(result.structuredContent, JSON.stringify(result)).toMatchObject({
        status: "done",
        next: expect.stringContaining("ui.activate"),
      });
      const { build } = result.structuredContent!.result as {
        build: { buildId: string; platform: string };
      };
      const review = {
        type: "ui.activate",
        platform: build.platform,
        buildId: build.buildId,
        expectedActiveBuildId: null,
      };
      expect(result.structuredContent?.next).toContain(JSON.stringify(review));
      const pending = await agent.call("opensteer_command", { command: review });
      expect(pending.structuredContent).toMatchObject({
        status: "pending",
        waitingFor: "person-action",
        next: expect.stringContaining("opensteer_state ui"),
      });
      expect(
        (await agent.call("opensteer_command", { command: { ...review, confirmation: true } }))
          .structuredContent,
      ).toMatchObject({ error: { code: "invalid_input" } });
    };
    const disconnect = async (connectionId: string) => {
      unwrapRpcResult(
        await host.api["commands.dispatch"]({
          type: "connection.revoke",
          connectionId,
          idempotencyKey: randomUUID(),
        }),
      );
    };
    const settingsRevision = async () => {
      const read = await host.api["resources.detail.get"]({ kind: "settings" });
      if (!read.ok) throw new Error("Missing settings");
      return read.data.revision;
    };
    const state = async () => unwrapRpcResult(await host.api["ui.get"]({})).platforms;
    const plugin = await installPagePlugin(host, home);
    answerSidebar(host);

    // The person's own interface, kept but not active.
    await writeStamp(join(home, "mine"));
    await writeFile(join(home, "mine", "index.html"), "<!doctype html><title>Mine</title>");
    const mine = await publish(host, "mine", false);

    // A full-access connection stages both previews. Only the person activates them.
    const agent = await agentOf();
    try {
      await writeStamp(join(home, "theirs"));
      await writeFile(join(home, "theirs", "index.html"), "<!doctype html><title>Theirs</title>");
      await command(agent, { type: "ui.publish", platform: "web", path: "theirs" });
      await writeLayout(home, "ui/phone", sampleLayout(plugin), screenFiles);
      await command(agent, { type: "ui.publish", platform: "mobile", path: "ui/phone" });
    } finally {
      await agent.close();
    }
    const staged = await state();
    expect(staged.web.active).toBeNull();
    expect(staged.mobile.active).toBeNull();
    await activate(host, staged.web.builds[0]!.buildId);
    await activate(host, staged.mobile.builds[0]!.buildId, "mobile");
    const published = await state();
    const theirs = published.web.active!;
    expect(theirs).toMatchObject({ author: { kind: "connection" } });
    expect(await (await page(host)).text()).toContain("Theirs");
    expect(published.mobile.layout).toEqual(sampleLayout(plugin));
    // The person has its screen open, listening for its plugin's data, when the connection
    // behind it is disconnected.
    const opened = await openScreen(host, published.mobile.active!.buildId);
    expect((await screen(host, opened)).statusCode).toBe(200);
    const events = await screenEvents(host, opened, plugin);

    const replacement = await publish(host, "mine");
    expect((await state()).web.restoreBuildId).toBe(theirs.buildId);
    const before = await settingsRevision();
    await disconnect(agent.id);
    // Open clients reread the Home's settings; the web page and the phone are the stock ones.
    expect(await settingsRevision()).not.toBe(before);
    const reverted = await state();
    expect(reverted.web.active).toBeNull();
    expect(reverted.mobile.active).toBeNull();
    expect(reverted.mobile.layout).toBeUndefined();
    expect(await (await page(host)).text()).toContain("Standard Opensteer");
    // A reverted interface's screens hear and call nothing any more.
    // Whatever it was sent last, the stream ends.
    const ended = async () => {
      for (;;) if ((await events.next()).done) return true;
    };
    await expect(ended()).resolves.toBe(true);
    expect((await screen(host, opened)).statusCode).toBe(403);
    expect(
      (
        await screen(host, opened, {
          method: "plugins.call",
          params: { pluginId: plugin, tool: "listThreads", input: {} },
        })
      ).statusCode,
    ).toBe(403);
    expect(reverted.web.restoreBuildId).toBeUndefined();
    expect(reverted.web.builds.map((build) => build.buildId).toSorted()).toEqual(
      [mine.buildId, theirs.buildId, replacement.buildId].toSorted(),
    );
    expect(reverted.mobile.builds[0]?.revoked).toBe(true);
    await expect(activate(host, theirs.buildId)).rejects.toThrow(/connected/u);
    await expect(activate(host, published.mobile.active!.buildId, "mobile")).rejects.toThrow(
      /connected/u,
    );
    await activate(host, mine.buildId);
    expect(await (await page(host)).text()).toContain("Mine");
  });
});

it("ends an agent whose time ran out with both its task and its interface", async () => {
  await withHome(async (host, home) => {
    const database = host.host.store.database;
    const { ownerId } = await database
      .selectFrom("personalSettings")
      .select("ownerId")
      .executeTakeFirstOrThrow();
    const agent = await connectAgent(
      { origin: host.hostOrigin, ownerId, store: host.host.store },
      { scope: "everything" },
    );
    try {
      await writeStamp(join(home, "theirs"));
      await writeFile(join(home, "theirs", "index.html"), "<!doctype html><title>Theirs</title>");
      const sent = await agent.call("opensteer_command", {
        command: { type: "ui.publish", platform: "web", path: "theirs" },
      });
      expect(sent.structuredContent, JSON.stringify(sent)).toMatchObject({ status: "done" });
      const task = await agent.call("opensteer_task_create", { message: "Watch the build" });
      expect(task.structuredContent, JSON.stringify(task)).toMatchObject({ status: "open" });
    } finally {
      await agent.close();
    }
    const web = async () => unwrapRpcResult(await host.api["ui.get"]({})).platforms.web;
    await activate(host, (await web()).builds[0]!.buildId);
    await database
      .updateTable("agentConnections")
      .set({ expiresAt: new Date(Date.now() - 1_000) })
      .where("id", "=", agent.id)
      .execute();
    // One transaction, whose lock order the suite checks: its tasks, then its interfaces.
    await host.host.store.driveConnectionCleanups();
    expect(await web()).toMatchObject({ active: null, builds: [{ revoked: true }] });
    expect(await (await page(host)).text()).toContain("Standard Opensteer");
  });
});

it("puts the stock interface back when the connection whose approved ask published it is disconnected", async () => {
  await withHome(async (host, home) => {
    const database = host.host.store.database;
    const { ownerId } = await database
      .selectFrom("personalSettings")
      .select("ownerId")
      .executeTakeFirstOrThrow();
    // A connection with the whole Home, below Full access: its publish asks the person.
    const agent = await connectAgent(
      { origin: host.hostOrigin, ownerId, store: host.host.store },
      { scope: "everything" },
      "approval-required",
    );
    await writeStamp(join(home, "theirs"));
    await writeFile(join(home, "theirs", "index.html"), "<!doctype html><title>Theirs</title>");
    try {
      const asked = await agent.call("opensteer_command", {
        command: { type: "ui.publish", platform: "web", path: "theirs" },
      });
      expect(asked.structuredContent, JSON.stringify(asked)).toMatchObject({ status: "pending" });
      const requestId = RequestIdSchema.parse(asked.structuredContent?.requestId);
      unwrapRpcResult(
        await host.api["commands.dispatch"]({
          type: "request.command.approve",
          requestId,
          idempotencyKey: randomUUID(),
          expectedRevision: (await host.host.store.requests.revision(requestId))!,
        }),
      );
      const staged = unwrapRpcResult(await host.api["ui.get"]({})).platforms.web;
      expect(staged.active).toBeNull();
      const buildId = staged.builds[0]!.buildId;
      const receipt = await agent.call("opensteer_request_read", { requestId });
      expect(receipt.structuredContent?.request).toMatchObject({
        status: "approved-done",
        outcome: {
          status: "done",
          result: { type: "ui.publish", build: { buildId, platform: "web", replaces: null } },
        },
      });
      expect(JSON.stringify(receipt.structuredContent)).not.toContain('"author"');
      await activate(host, buildId);
    } finally {
      await agent.close();
    }
    const active = unwrapRpcResult(await host.api["ui.get"]({})).platforms.web.active;
    expect(active).toMatchObject({ author: { kind: "connection" } });
    expect(await (await page(host)).text()).toContain("Theirs");

    unwrapRpcResult(
      await host.api["commands.dispatch"]({
        type: "connection.revoke",
        connectionId: agent.id,
        idempotencyKey: randomUUID(),
      }),
    );
    // The connection behind the interface has ended, so the stock one is back.
    expect(unwrapRpcResult(await host.api["ui.get"]({})).platforms.web.active).toBeNull();
    expect(await (await page(host)).text()).toContain("Standard Opensteer");
  });
});

it("never answers one hashed asset URL as immutable with two different files", async () => {
  await withHome(async (host, home) => {
    const asset = "assets/mine-12345678.js";
    // The person's own interface and its chunk.
    await mkdir(join(home, "mine", "assets"), { recursive: true });
    await writeStamp(join(home, "mine"));
    await writeFile(join(home, "mine", "index.html"), "<!doctype html><title>Mine</title>");
    await writeFile(join(home, "mine", asset), "mine chunk");
    const mine = await publish(host, "mine");
    // Another build holds a different file at the URL the person's interface loads its chunk from.
    await mkdir(join(home, "planted", "assets"), { recursive: true });
    await writeStamp(join(home, "planted"));
    await writeFile(join(home, "planted", "index.html"), "<!doctype html><title>Planted</title>");
    await writeFile(join(home, "planted", asset), "globalThis.planted=true");
    await publish(host, "planted");
    const whilePlanted = await page(host, `/${asset}`);
    expect(await activate(host, mine.buildId)).toEqual({ ...mine, activation: 2 });
    const whileMine = await page(host, `/${asset}`);
    expect(await whileMine.text()).toBe("mine chunk");
    // A browser keeps an immutable answer for a year without asking again, so every immutable
    // answer for this URL has to be the same file.
    const immutable = [whilePlanted, whileMine].filter((response) =>
      response.headers.get("cache-control")?.includes("immutable"),
    );
    expect(new Set(immutable.map((response) => response.headers.get("etag"))).size).toBeLessThan(2);
    // A build's files are cached and asked about on each use: its strong tag answers 304, and a
    // switch to another build's file at that URL changes the tag, so no stale file is loaded.
    for (const [path, body] of [
      [`/${asset}`, "mine chunk"],
      ["/", "<!doctype html><title>Mine</title>"],
      ["/settings", "<!doctype html><title>Mine</title>"],
    ] as const) {
      const fresh = await page(host, path);
      if (!path.startsWith("/assets/")) {
        expect(fresh.headers.get("cache-control")).toBe("no-store");
        expect(await fresh.text()).toContain("opensteer-start.js");
        continue;
      }
      expect(fresh.headers.get("cache-control"), path).toBe("no-cache");
      expect(fresh.headers.get("x-frame-options"), path).toBe("DENY");
      expect(fresh.headers.get("etag"), path).toBe(`"${digest(body)}"`);
      expect(await fresh.text(), path).toBe(body);
      const unchanged = await page(host, path, { "if-none-match": `"${digest(body)}"` });
      expect(unchanged.status, path).toBe(304);
      expect(await unchanged.text(), path).toBe("");
    }
    expect(whilePlanted.headers.get("etag")).toBe(`"${digest("globalThis.planted=true")}"`);
    expect(
      (await page(host, `/${asset}`, { "if-none-match": `"${digest("globalThis.planted=true")}"` }))
        .status,
    ).toBe(200);
  });
});

it("accepts only one of two choices made from Standard", async () => {
  await withHome(async (host, home) => {
    await writeStamp(join(home, "pair"));
    await writeFile(join(home, "pair", "index.html"), "choice");
    const builds = [await publish(host, "pair", false), await publish(host, "pair", false)];
    const results = await Promise.all(
      builds.map(({ buildId }) =>
        host.api["commands.dispatch"]({
          type: "ui.activate",
          platform: "web",
          buildId,
          expectedActiveBuildId: null,
          idempotencyKey: randomUUID(),
        }),
      ),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.find((r) => !r.ok)?.error.message).toContain("changed");
  });
});
