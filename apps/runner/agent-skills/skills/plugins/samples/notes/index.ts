import { Ask, McpServer } from "apps";
import { Clock, Cron, Effect, FileSystem, Layer, Schema } from "effect";
import { McpProtocol, Tool, Toolkit } from "effect/ai";
import { ClusterCron } from "effect/cluster";
import { SqlClient } from "effect/sql";
import { Activity, DurableClock, Workflow, WorkflowEngine } from "effect/workflow";

const archive = ClusterCron.make({
  name: "archive",
  cron: Cron.parseUnsafe("0 0 9 * * *", "UTC"),
  execute: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE notes SET archived = 1 WHERE archived = 0`;
  }).pipe(Effect.orDie),
});

const Report = Workflow.make("Report", {
  payload: { day: Schema.String },
  idempotencyKey: ({ day }) => day,
});
const report = Report.toLayer(({ day }) =>
  Effect.gen(function* () {
    const started = yield* Activity.make({
      name: "started",
      success: Schema.Finite,
      execute: Clock.currentTimeMillis,
    });
    yield* DurableClock.sleep({ name: "pause", duration: "1 hour" });
    yield* Activity.make({ name: "record", execute: Effect.log(day, started) });
  }),
);

const add = Tool.make("add", {
  parameters: Schema.Struct({ body: Schema.String }),
  success: Schema.String,
});
const start = Tool.make("start_report", {
  parameters: Schema.Struct({ day: Schema.String }),
  dependencies: [WorkflowEngine.WorkflowEngine],
  success: Schema.String,
});
const tools = Toolkit.make(add, start);
const live = tools.toLayer(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const files = yield* FileSystem.FileSystem;
    return {
      add: ({ body }) =>
        Effect.gen(function* () {
          const { confirm } = yield* Ask.ask({
            message: "Save this note?",
            schema: Schema.Struct({ confirm: Schema.Boolean }),
          });
          if (!confirm) return "Skipped";
          yield* sql`INSERT INTO notes (body) VALUES (${body})`.pipe(Effect.orDie);
          yield* files.writeFileString("/latest.txt", body).pipe(Effect.orDie);
          return "Saved";
        }).pipe(Effect.catchTag("ElicitationDeclined", () => Effect.succeed("Skipped"))),
      start_report: ({ day }) => Report.execute({ day }, { discard: true }).pipe(Effect.orDie),
    };
  }),
);

const guide = McpServer.skill({
  uri: "skill://notes/SKILL.md",
  files: {
    "SKILL.md": "---\nname: notes\ndescription: Save a note\n---\nUse add to save a note.",
  },
});
const server = Layer.mergeAll(
  McpServer.toolkit(tools).pipe(Layer.provide(live)),
  Ask.layer,
  guide,
).pipe(
  Layer.provide(
    McpServer.layerHttpRequestScoped({
      name: "notes",
      version: "1.0.0",
      path: "/mcp",
      protocols: [McpProtocol.v2026_07_28],
    }),
  ),
);
export const app = Layer.mergeAll(server, archive, report);
