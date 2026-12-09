import { randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createId } from "@opensteer/core";
import { unwrapRpcResult } from "@opensteer/client/host";
import { hostApiVersion, interfaceEpoch } from "@opensteer/deployment-authority";
import {
  cloneTestDatabase,
  ownTestDatabaseProducer,
} from "@opensteer/database/test-support/database";
import { personalWebBuildId, uiBuildStampPath, type UiPlatform } from "@opensteer/protocol";
import { writeWebDistributionManifest } from "../../../../scripts/write-web-distribution-manifest.mjs";
import {
  startPersonalRuntime,
  type PersonalRuntime,
} from "../runtime/personal-startup.test-support.js";
import type { UiRelease } from "./ui-updates.js";

export const stockAsset = "assets/stock-12345678.js";
export const oldAsset = "assets/old-12345678.js";
export const stockExtension = "stock extension";

export interface UiHomeOptions {
  readonly stockDist?: string | undefined;
  /** Read at each Host start: a test changes the release, then restarts the Host. */
  readonly uiRelease?: UiRelease;
  readonly engineArguments?: readonly string[];
}

export interface StartedUiHome {
  readonly host: PersonalRuntime;
  readonly home: string;
  close(): Promise<void>;
}

/** Starts a Home with a stock web release, its Runner and a fake engine, signed in as its owner. */
export async function startHome(options: UiHomeOptions = {}): Promise<StartedUiHome> {
  const { stockDist, uiRelease, engineArguments } = options;
  const database = await cloneTestDatabase("host");
  const directory = await realpath(await mkdtemp(join(tmpdir(), "opensteer-ui-test-")));
  const home = join(directory, "agent-home");
  const stock = join(directory, "stock");
  let runtime: PersonalRuntime | undefined;
  const close = async () => {
    try {
      await runtime?.close();
    } finally {
      await database.drop();
      await rm(directory, { force: true, recursive: true });
    }
  };
  try {
    if (stockDist) {
      await cp(stockDist, stock, { recursive: true });
    } else {
      await mkdir(join(stock, "assets"), { recursive: true });
      await writeFile(
        join(stock, "index.html"),
        "<!doctype html><title>Standard Opensteer</title>",
      );
      await writeFile(
        join(stock, stockAsset),
        `globalThis.build=${JSON.stringify(personalWebBuildId)}`,
      );
      await writeFile(join(stock, "browser-extension.zip"), stockExtension);
    }
    await writeWebDistributionManifest({
      buildId: personalWebBuildId,
      directory: stock,
      hostVersion: "1.0.0",
    });
    const owned = await ownTestDatabaseProducer(database.url, async () => {
      const runtime = await startPersonalRuntime({
        databaseUrl: database.url,
        agentHome: { computerId: createId("runner"), path: home },
        ...(uiRelease ? { uiRelease } : {}),
        ...(engineArguments ? { engineArguments } : {}),
        webDistribution: {
          directory: stock,
          expectedHostVersion: "1.0.0",
          manifestPath: join(stock, "opensteer-web.json"),
        },
      });
      return { runtime, close: () => runtime.close() };
    });
    runtime = owned.runtime;
    return { host: runtime, home, close };
  } catch (error) {
    await close();
    throw error;
  }
}

/** A Home with a stock web release, its Runner and a fake engine, signed in as its owner. */
export async function withHome(
  run: (host: PersonalRuntime, home: string) => Promise<void>,
  options: UiHomeOptions = {},
) {
  const started = await startHome(options);
  try {
    await run(started.host, started.home);
  } finally {
    await started.close();
  }
}

export async function publish(host: PersonalRuntime, path: string, activate = true) {
  const result = unwrapRpcResult(
    await host.api["commands.dispatch"]({
      type: "ui.publish",
      platform: "web",
      path,
      activate,
      idempotencyKey: randomUUID(),
    }),
  );
  if (result.type !== "ui.publish") throw new Error("Expected a publication receipt");
  return result.build;
}

export async function activate(
  host: PersonalRuntime,
  buildId: string | null,
  platform: UiPlatform = "web",
) {
  const result = unwrapRpcResult(
    await host.api["commands.dispatch"]({
      type: "ui.activate",
      platform,
      buildId,
      idempotencyKey: randomUUID(),
    }),
  );
  if (result.type !== "ui.activate") throw new Error("Expected an activation receipt");
  return result.active;
}

export function page(host: PersonalRuntime, path = "/", headers?: Record<string, string>) {
  return fetch(new URL(path, host.hostOrigin), headers ? { headers } : undefined);
}

/** Publishes a phone interface from its folder in Agent home, as the person does. */
export async function publishLayout(host: PersonalRuntime, path: string, activate = true) {
  const result = unwrapRpcResult(
    await host.api["commands.dispatch"]({
      type: "ui.publish",
      platform: "mobile",
      path,
      activate,
      idempotencyKey: randomUUID(),
    }),
  );
  if (result.type !== "ui.publish") throw new Error("Expected a publication receipt");
  return result.build;
}

/** The layout the phone draws now, or undefined for the standard interface. */
export async function phoneLayout(host: PersonalRuntime) {
  return unwrapRpcResult(await host.api["ui.get"]({})).platforms.mobile.layout;
}

/** A plugin with one stored page, published by the person: something a layout can name. */
export async function installPagePlugin(host: PersonalRuntime, home: string, name = "Elsewhere") {
  const folder = `${name.toLowerCase()}-page`;
  await mkdir(join(home, folder), { recursive: true });
  await writeFile(join(home, folder, "index.html"), `<!doctype html><title>${name}</title>`);
  const result = unwrapRpcResult(
    await host.api["commands.dispatch"]({
      type: "plugins.publish",
      idempotencyKey: randomUUID(),
      name,
      parts: { pages: { path: folder } },
    }),
  );
  if (result.type !== "plugins.publish") throw new Error("Expected a publication receipt");
  return result.pluginId;
}

/**
 * A phone interface's folder in Agent home: `layout` as its layout.json, and `screens`, by path,
 * beside it.
 */
export async function writeLayout(
  home: string,
  folder: string,
  layout: unknown,
  screens: Readonly<Record<string, string>> = {},
) {
  await mkdir(join(home, folder), { recursive: true });
  await writeFile(
    join(home, folder, "layout.json"),
    typeof layout === "string" ? layout : JSON.stringify(layout),
  );
  for (const [path, content] of Object.entries(screens)) {
    await mkdir(dirname(join(home, folder, path)), { recursive: true });
    await writeFile(join(home, folder, path), content);
  }
}

export const sampleLayout = (plugin: string, title = "Threads") => ({
  version: 1,
  sidebar: [{ id: "threads", title, rows: { plugin, tool: "listThreads" } }],
});

/**
 * The stamp the repository's own build writes into a build: made from source of `from`, by
 * default this Opensteer's at an unknown revision.
 */
export async function writeStamp(
  folder: string,
  from: Pick<UiRelease, "interfaceEpoch" | "hostApiVersion" | "sourceRevision"> = {
    interfaceEpoch,
    hostApiVersion,
    sourceRevision: null,
  },
) {
  await mkdir(folder, { recursive: true });
  await writeFile(
    join(folder, uiBuildStampPath),
    JSON.stringify({
      interfaceEpoch: from.interfaceEpoch,
      hostApiVersion: from.hostApiVersion,
      sourceRevision: from.sourceRevision,
    }),
  );
}
