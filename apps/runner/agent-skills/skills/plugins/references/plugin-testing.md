# Try a draft or test in process

## On the Home

`opensteer_plugin_try` with `{path:"contacts"}` builds the folder, applies migrations and lists tools and declared accounts. It uses a fresh database, files and fake links, discards them afterwards and never publishes. Build errors appear in `build.errors`. A try lasts up to 60 seconds, one at a time per caller.

`calls` takes up to 20 entries in order. Use `{tool:"list",input:{limit:2},as:"ann"}` for a bare tool name (default user `test`) or `{job:"archive"}` to run one named job now. Time does not advance. Other jobs and queued workflows stay idle. The list is for the first tool caller. Tool results include `wouldWaitForApproval` under the current access mode. A try runs the call without opening an approval Request. Questions come back as input required.

Use `accounts:{"crm:ann":"fake"}` for a user slot, `{"status":"fake"}` for an app slot, and append `#work` for one of several links. Use the ID returned by the list tool when picking a link. Supply a field record instead of a token for several fields. The first declared sign-in method is used. `settings` maps names to strings.

Outbound requests get a local 403 by default, including package downloads. `allowNetwork:true` requires Auto or Full access. It permits real public requests, including writes, during the try. Discarding the draft cannot undo those effects. Only use made-up credentials.

## Offline in a working folder

Use Node 24. Set `SKILL` to the absolute folder containing the plugins `SKILL.md`. In a fresh directory, `cp -R "$SKILL/samples/." .` copies the examples and TypeScript configuration. `tar -xzf "$SKILL/framework/apps-2.0.0-next.4.tgz"` places the framework, Effect and compiler in `node_modules` beside the examples. No package install is needed.

`node node_modules/typescript/lib/tsc.js --noEmit` checks the folder. `node --test contacts/check.ts` runs this test. The other examples have their own `check.ts`. Publish just the plugin folder, such as `contacts`.

<!-- sample: contacts/check.ts -->

```ts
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
```

`Testing.make` runs the real Layer in process. The default HTTP client uses real fetch. Pass `http` to simulate responses as above. `tokens` and `settings` supply fake values. `approval(name, input, caller)` reads a per-call decision. A null decision uses the normal rule. For a question, pass back `requestState` and an answer keyed by the returned question ID. [The notes test](../samples/notes/check.ts) also provides migrations, queries SQLite and uses `advance` to move the fake clock.
