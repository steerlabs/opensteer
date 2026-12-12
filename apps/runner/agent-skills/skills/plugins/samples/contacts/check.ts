import assert from "node:assert/strict";
import { test } from "node:test";
import * as Testing from "apps/testing";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { HttpClient, HttpClientResponse } from "effect/http";
import { app } from "./index.ts";

await test("a caller lists contacts and tries a duplicate", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const http = HttpClient.make((request) => {
          assert.equal(request.headers.authorization, "Bearer fake-key");
          assert.equal(request.url, "https://api.crm.example/contacts");
          if (request.method === "POST") {
            assert.equal(request.body._tag, "Uint8Array");
            assert.equal(new TextDecoder().decode(request.body.body), '{"email":"a@example.com"}');
            return Effect.succeed(
              HttpClientResponse.fromWeb(request, new Response(null, { status: 409 })),
            );
          }
          assert.deepEqual(request.urlParams.params, [["limit", "2"]]);
          return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json([])));
        });
        const crm = yield* Testing.make(app, { tokens: { "crm:ann": "fake-key" }, http });
        const caller = { as: "ann" };
        const tools = yield* crm.listTools(caller);
        assert.equal(tools.find((tool) => tool.name === "list")?.annotations?.readOnlyHint, true);
        assert.deepEqual((yield* crm.callTool("list", { limit: 2 }, caller)).structured, []);
        const result = yield* crm.callTool("add", { email: "a@example.com" }, caller);
        assert.equal(result.isError, true);
        assert.match(result.text ?? "", /Email already exists/u);
      }),
    ).pipe(Effect.provide(TestClock.layer())),
  ));
