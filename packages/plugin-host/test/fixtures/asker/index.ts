import { Ask, McpServer } from "apps";
import { Effect, Layer, Schema } from "effect";
import { McpProtocol, Tool, Toolkit } from "effect/ai";
import { SqlClient } from "effect/sql";

const Add = Tool.make("add_note", {
  description: "Add a note",
  parameters: Schema.Struct({ text: Schema.String }),
  success: Schema.Struct({ notes: Schema.Finite }),
});
const Clear = Tool.make("clear_notes", {
  description: "Delete every note, after asking",
  success: Schema.Struct({ outcome: Schema.String, handlerRuns: Schema.Finite }),
});
const Tools = Toolkit.make(Add, Clear);

const Live = Tools.toLayer(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return {
      add_note: ({ text }) =>
        Effect.gen(function* () {
          yield* sql`INSERT INTO notes (text) VALUES (${text})`;
          const rows = yield* sql<{ n: number }>`SELECT count(*) AS n FROM notes`;
          return { notes: rows[0]?.n ?? 0 };
        }).pipe(Effect.orDie),
      clear_notes: () =>
        Effect.gen(function* () {
          // Counts how many times the handler's top ran, to show what "runs again from the top" means.
          yield* sql`INSERT INTO attempts (at) VALUES (${Date.now()})`.pipe(Effect.orDie);
          const { confirm } = yield* Ask.ask({
            message: "Delete all notes?",
            schema: Schema.Struct({ confirm: Schema.Boolean }),
          });
          const runs = yield* sql<{ n: number }>`SELECT count(*) AS n FROM attempts`.pipe(
            Effect.orDie,
          );
          if (!confirm) return { outcome: "kept", handlerRuns: runs[0]?.n ?? 0 };
          const gone = yield* sql`DELETE FROM notes RETURNING id`.pipe(Effect.orDie);
          return { outcome: `deleted ${gone.length}`, handlerRuns: runs[0]?.n ?? 0 };
        }).pipe(
          Effect.catchTag("ElicitationDeclined", () =>
            Effect.succeed({ outcome: "declined", handlerRuns: -1 }),
          ),
        ),
    };
  }),
);

export const app = Layer.mergeAll(
  McpServer.toolkit(Tools).pipe(Layer.provide(Live)),
  Ask.layer,
).pipe(
  Layer.provide(
    McpServer.layerHttpRequestScoped({
      name: "asker",
      version: "1.0.0",
      path: "/mcp",
      protocols: [McpProtocol.v2026_07_28],
    }),
  ),
);
