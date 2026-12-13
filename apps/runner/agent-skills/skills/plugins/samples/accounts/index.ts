import { Accounts, McpServer, Provider, Settings } from "apps";
import { Effect, Layer, Redacted, Schema } from "effect";
import { McpProtocol, Tool, Toolkit } from "effect/ai";
import { HttpClient } from "effect/http";

const mailbox = Provider.oauth2({
  name: "Mail",
  authorizationUrl: "https://mail.example/authorize",
  tokenUrl: "https://mail.example/token",
  scopes: ["messages.read"],
  hosts: ["api.mail.example"],
});
const accounts = Accounts.declare({
  user: { mail: Provider.many(mailbox) },
  app: { status: Provider.apiKey({ name: "Status", label: "Key", hosts: ["status.example"] }) },
});
const settings = Settings.declare({ REGION: Settings.text("Region", { default: "east" }) });

const status = Effect.gen(function* () {
  const account = yield* accounts.app.status;
  const key = yield* account.accessToken;
  const client = yield* HttpClient.HttpClient;
  const response = yield* client.get("https://status.example/health", {
    headers: { "X-Api-Key": Redacted.value(key) },
    urlParams: { region: yield* settings.REGION },
  });
  return response.status;
});

const common = { dependencies: [HttpClient.HttpClient], failure: Schema.String };
const list = Tool.make("mailboxes", {
  ...common,
  success: Schema.Array(Schema.Struct({ id: Schema.String, label: Schema.String })),
}).annotate(Tool.Readonly, true);
const inbox = Tool.make("inbox", {
  ...common,
  parameters: Schema.Struct({ id: Schema.String }),
  success: Schema.String,
}).annotate(Tool.Readonly, true);
const health = Tool.make("health", { ...common, success: Schema.Int }).annotate(
  Tool.Readonly,
  true,
);
const tools = Toolkit.make(list, inbox, health);
const live = tools.toLayer({
  mailboxes: () =>
    accounts.user.mail.mine.pipe(
      Effect.map((all) => all.map(({ id, label }) => ({ id, label }))),
      Effect.mapError(String),
    ),
  inbox: ({ id }) =>
    Effect.gen(function* () {
      const mail = yield* accounts.user.mail.pick(id);
      const response = yield* mail.http.get("https://api.mail.example/inbox");
      return yield* response.text;
    }).pipe(Effect.mapError(String)),
  health: () => status.pipe(Effect.mapError(String)),
});
export const app = McpServer.toolkit(tools).pipe(
  Layer.provide(live),
  Layer.provide(
    McpServer.layerHttpRequestScoped({
      name: "mail",
      version: "1.0.0",
      path: "/mcp",
      protocols: [McpProtocol.v2026_07_28],
    }),
  ),
);
