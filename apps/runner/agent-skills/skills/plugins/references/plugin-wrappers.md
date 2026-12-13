# Wrap OpenAPI, GraphQL or remote MCP

For a service URL alone, `opensteer_plugin_install` can install it directly. For selected operations alongside your own tools, merge wrapper Layers into the server. Give each a distinct prefix.

The [shop example](../samples/wrappers/index.ts) exposes one public OpenAPI operation and uses the caller's bearer token for GraphQL and remote MCP. `allowedOrigin` limits where the OpenAPI description can direct calls. `operations.allow` selects operation IDs. The GraphQL wrapper derives names from the operation kind and field. The remote proxy lists the other server's tools.

<!-- sample: wrappers/index.ts -->

```ts
import { Accounts, McpServer, Provider, RemoteMcp } from "apps";
import { OpenApi } from "apps/openapi";
import { GraphQl } from "apps/graphql";
import { Effect, Layer } from "effect";
import { McpProtocol } from "effect/ai";

const accounts = Accounts.declare({
  user: { shop: Provider.apiKey({ name: "Shop", label: "Key", hosts: ["shop.example"] }) },
});
const http = Effect.map(accounts.user.shop.mine, (account) => account.http);

const pets = OpenApi.tools({
  prefix: "pets",
  description: "Pet shop catalog",
  source: { url: "https://shop.example/openapi.json" },
  allowedOrigin: "https://shop.example",
  operations: { allow: ["listPets"] },
});
const inventory = GraphQl.tools({
  prefix: "stock",
  description: "Stock by store",
  url: "https://shop.example/graphql",
  operations: { allow: ["query_inventory"] },
  http,
});
const remote = RemoteMcp.proxy({
  prefix: "shop",
  description: "The shop's order tools",
  url: "https://shop.example/mcp",
  http,
});

export const app = Layer.mergeAll(pets, inventory, remote).pipe(
  Layer.provide(
    McpServer.layerHttpRequestScoped({
      name: "shop",
      version: "1.0.0",
      path: "/mcp",
      protocols: [McpProtocol.v2026_07_28],
    }),
  ),
);
```

Discovery can fetch a specification or call a service. Missing credentials can leave the public part available with a `connect` tool for the rest. Use `plugin_describe` for the generated input shape. [The offline test](../samples/wrappers/check.ts) serves a small specification in memory and calls `pets.listPets`.
