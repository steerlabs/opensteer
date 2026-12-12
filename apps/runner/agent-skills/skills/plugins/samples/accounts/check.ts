import assert from "node:assert/strict";
import { test } from "node:test";
import * as Testing from "apps/testing";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { HttpClient, HttpClientResponse } from "effect/http";
import { app } from "./index.ts";

await test("mail selects a linked inbox and the status service takes a custom header", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const http = HttpClient.make((request) => {
          if (request.url === "https://status.example/health") {
            assert.equal(request.headers["x-api-key"], "fake-status");
            assert.equal(request.headers.authorization, undefined);
            assert.deepEqual(request.urlParams.params, [["region", "east"]]);
          } else {
            assert.equal(request.headers.authorization, "Bearer fake-work");
          }
          return Effect.succeed(HttpClientResponse.fromWeb(request, new Response("Inbox")));
        });
        const mail = yield* Testing.make(app, {
          tokens: {
            status: "fake-status",
            "mail:ann#work": "fake-work",
            "mail:ann#home": "fake-home",
          },
          http,
        });
        const caller = { as: "ann" };
        const boxes = yield* mail.callTool("mailboxes", {}, caller);
        assert.deepEqual(boxes.structured, [
          { id: "work", label: "work" },
          { id: "home", label: "home" },
        ]);
        assert.equal((yield* mail.callTool("inbox", { id: "work" }, caller)).structured, "Inbox");
        assert.equal((yield* mail.callTool("inbox", { id: "work" }, { as: "bob" })).isError, true);
        assert.equal((yield* mail.callTool("health", {}, caller)).structured, 200);
      }),
    ).pipe(Effect.provide(TestClock.layer())),
  ));
