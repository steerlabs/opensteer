import assert from "node:assert/strict";
import { test } from "node:test";
import * as Testing from "apps/testing";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { HttpClient, HttpClientResponse } from "effect/http";
import { app } from "./index.ts";

await test("the shop lists an open operation beside parts that need an account", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const http = HttpClient.make((request) => {
          const response = request.url.endsWith("/openapi.json")
            ? Response.json({
                openapi: "3.1.0",
                info: { title: "Shop", version: "1.0.0" },
                servers: [{ url: "https://shop.example" }],
                paths: {
                  "/pets": {
                    get: {
                      operationId: "listPets",
                      responses: { "200": { description: "Pet list" } },
                    },
                  },
                },
              })
            : Response.json({ pets: ["Max"] });
          return Effect.succeed(HttpClientResponse.fromWeb(request, response));
        });
        const shop = yield* Testing.make(app, { http });
        const caller = { as: "ann" };
        const tools = yield* shop.listTools(caller);
        assert.deepEqual(tools.map((t) => t.name).sort(), ["connect", "pets.listPets"]);
        assert.deepEqual((yield* shop.callTool("pets.listPets", {}, caller)).structured, {
          pets: ["Max"],
        });
      }),
    ).pipe(Effect.provide(TestClock.layer())),
  ));
