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
