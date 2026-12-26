import * as NodeServices from "@effect/platform-node/NodeServices";
import * as PgClient from "@effect/sql-pg/PgClient";
import { makePluginEngineStorage } from "@opensteer/plugin-engine-sdk";
import { Effect, Layer, ManagedRuntime, Redacted } from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import { SqlClient } from "effect/sql";
import { migrateEngineProduct } from "./engine-storage.js";

/** The engine's tables as `startEngine` creates them, optionally without its product tables. */
export async function createEngineSchema(url: string, product = true) {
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
        yield* storage.migrate;
        if (product) yield* migrateEngineProduct(client);
      }),
    );
  } finally {
    await runtime.dispose();
  }
}
