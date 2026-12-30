import * as NodeServices from "@effect/platform-node/NodeServices";
import * as PgClient from "@effect/sql-pg/PgClient";
import {
  makePluginEngineStorage,
  pluginEngineStorageVersions,
} from "@opensteer/plugin-engine-sdk/core";
import { Effect, Layer, ManagedRuntime, Redacted } from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import { SqlClient } from "effect/sql";
import { migrateEngineProduct } from "./engine-storage.js";

/** The layouts the engine's tables had, oldest first. */
export const engineTableVersions = pluginEngineStorageVersions;

/**
 * The engine's tables as `startEngine` creates them, optionally without its product tables. With
 * `grownTo` they are those of a Home whose engine came to that version from the oldest one.
 */
export async function createEngineTables(
  url: string,
  options: { readonly product?: boolean; readonly grownTo?: string } = {},
): Promise<void> {
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      NodeServices.layer,
      Digest.layerWebCrypto,
      SecureRandom.layerWebCrypto,
      PgClient.layer({
        url: Redacted.make(url),
        startupParameters: { search_path: "plugin_engine", timezone: "UTC" },
        maxConnections: 1,
      }),
    ),
  );
  try {
    await runtime.runPromise(
      Effect.gen(function* () {
        const client = yield* SqlClient.SqlClient;
        yield* client.unsafe("CREATE SCHEMA IF NOT EXISTS plugin_engine");
        const storage = yield* makePluginEngineStorage({ provider: "postgresql" });
        yield* options.grownTo === undefined ? storage.migrate : storage.growTo(options.grownTo);
        if (options.product ?? true) yield* migrateEngineProduct(client);
      }),
    );
  } finally {
    await runtime.dispose();
  }
}
