import { Accounts, McpServer, Provider } from "apps";
import { Effect, Layer, Schema } from "effect";
import { McpProtocol, Tool, Toolkit } from "effect/ai";
import { HttpClient, HttpClientResponse } from "effect/http";

const Bank = Provider.apiKey({ name: "Bank", label: "API key", hosts: ["api.bank.example"] });
export const accounts = Accounts.declare({ user: { bank: Provider.many(Bank) } });

const Mine = Tool.make("my_accounts", {
  description: "The caller's linked bank accounts",
  success: Schema.Array(Schema.Struct({ id: Schema.String, label: Schema.String })),
  dependencies: [HttpClient.HttpClient],
}).annotate(Tool.Readonly, true);
const Who = Tool.make("whoami", {
  description: "Ask the bank who one linked account is",
  parameters: Schema.Struct({ accountId: Schema.String }),
  success: Schema.Record(Schema.String, Schema.Unknown),
  dependencies: [HttpClient.HttpClient],
}).annotate(Tool.Readonly, true);
const Tools = Toolkit.make(Mine, Who);

const Live = Tools.toLayer({
  my_accounts: () =>
    Effect.map(accounts.user.bank.mine, (all) =>
      all.map((a) => ({ id: a.id, label: a.label })),
    ).pipe(Effect.orDie),
  whoami: ({ accountId }) =>
    Effect.gen(function* () {
      const account = yield* accounts.user.bank.pick(accountId);
      return yield* HttpClientResponse.schemaBodyJson(Schema.Record(Schema.String, Schema.Unknown))(
        yield* account.http.get("https://api.bank.example/whoami"),
      );
    }).pipe(Effect.orDie),
});

export const app = McpServer.toolkit(Tools).pipe(
  Layer.provide(Live),
  Layer.provide(
    McpServer.layerHttpRequestScoped({
      name: "multi",
      version: "1.0.0",
      path: "/mcp",
      protocols: [McpProtocol.v2026_07_28],
    }),
  ),
);
