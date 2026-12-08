import { randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createId } from "@opensteer/core";
import { unwrapRpcResult } from "@opensteer/client/host";
import { hostApiVersion, interfaceEpoch } from "@opensteer/deployment-authority";
import {
  cloneTestDatabase,
  ownTestDatabaseProducer,
} from "@opensteer/database/test-support/database";
import { personalWebBuildId, uiBuildStampPath, type UiPlatform } from "@opensteer/protocol";
import { expect } from "vitest";
import { writeWebDistributionManifest } from "../../../../scripts/write-web-distribution-manifest.mjs";
import {
  startPersonalRuntime,
  type PersonalRuntime,
} from "../runtime/personal-startup.test-support.js";
import type { UiRelease } from "./ui-updates.js";

export const stockAsset = "assets/stock-12345678.js";
export const oldAsset = "assets/old-12345678.js";
export const stockExtension = "stock extension";

/** A Home with a stock web release, its Runner and a fake engine, signed in as its owner. */
export async function withHome(
  run: (host: PersonalRuntime, home: string) => Promise<void>,
  options: {
    readonly stockDist?: string | undefined;
    /** Read at each Host start: a test changes the release, then restarts the Host. */
    readonly uiRelease?: UiRelease;
    readonly engineArguments?: readonly string[];
  } = {},
) {
  const { stockDist, uiRelease, engineArguments } = options;
  const database = await cloneTestDatabase("host");
  const directory = await realpath(await mkdtemp(join(tmpdir(), "opensteer-ui-test-")));
  const home = join(directory, "agent-home");
  const stock = join(directory, "stock");
  let runtime: PersonalRuntime | undefined;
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
    await run(runtime, home);
  } finally {
    try {
      await runtime?.close();
    } finally {
      await database.drop();
      await rm(directory, { force: true, recursive: true });
    }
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

/** What the phone's updater is told to load: the active mobile build, or null for the stock one. */
export async function phoneBuild(host: PersonalRuntime, runtimeVersion: string) {
  const response = await host.host.app.inject({
    method: "GET",
    url: "/v1/ui/mobile/expo/credential",
    headers: {
      cookie: host.sessionCookie,
      "expo-platform": "ios",
      "expo-runtime-version": runtimeVersion,
    },
  });
  expect(response.statusCode).toBe(200);
  return response.json<{ buildId: string | null }>().buildId;
}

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

/** An `expo export` folder for iOS, as the agent would publish it after the repository's build. */
export async function writeMobileExport(folder: string, from?: Parameters<typeof writeStamp>[1]) {
  await writeStamp(folder, from);
  await writeFile(join(folder, "ios.hbc"), "a custom ios bundle");
  await writeFile(
    join(folder, "metadata.json"),
    JSON.stringify({
      version: 0,
      bundler: "metro",
      fileMetadata: { ios: { bundle: "ios.hbc", assets: [] } },
    }),
  );
  await writeFile(join(folder, "expoConfig.json"), JSON.stringify({ name: "Mine" }));
}
