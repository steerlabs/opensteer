import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import {
  DestinationRefused,
  safeDispatcher,
  type OwnAddress,
} from "@opensteer/plugin-engine-utils/safe-fetch";
import * as Undici from "@effect/platform-node/Undici";
import { Effect, Exit, Schema, Scope } from "effect";
import { expect, it, type TestContext } from "vitest";
import { PrivateFetch, privateFetchHeader } from "../contracts/private-fetch.ts";
import { privateFetchHandler } from "./private-fetch.ts";

const listen = async (
  test: TestContext,
  listener: (...sent: Parameters<RequestListener>) => unknown,
) => {
  const server = createServer((...sent) => void listener(...sent));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  test.onTestFinished(() => void server.close().closeAllConnections());
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};
const scoped = async <A>(test: TestContext, work: Effect.Effect<A, never, Scope.Scope>) => {
  const scope = await Effect.runPromise(Scope.make());
  test.onTestFinished(() => Effect.runPromise(Scope.close(scope, Exit.void)));
  return Effect.runPromise(Effect.provideService(work, Scope.Scope, scope));
};
const at =
  (origin: string): OwnAddress =>
  (url) =>
    new URL(url).origin === origin;

it("never connects to the host's own address, whatever name resolves to it", async (test) => {
  const seen: string[] = [];
  const home = await listen(test, (request, response) => {
    seen.push(request.url!);
    response.end("home");
  });
  const beside = await listen(test, (_request, response) => response.end("crm"));
  const { port } = new URL(home);
  const policy = {
    allowLoopbackHttp: false,
    allowedHttpOrigins: [
      `http://crm.acme.test:${port}`,
      `http://crm.acme.test:${new URL(beside).port}`,
    ],
  } as never;
  // A name of the company's that points at this computer, and one that points there as IPv6.
  const resolve = (address: string, family: number) =>
    safeDispatcher(
      policy,
      (_name, _options, answer) => answer(null, [{ address, family }]),
      at(home),
    );
  const ask = async (dispatcher: Undici.Agent, url: string) => {
    const answer = await Undici.request(url, { dispatcher });
    return answer.body.text();
  };
  const plain = await scoped(test, resolve("127.0.0.1", 4));
  const mapped = await scoped(test, resolve("::ffff:127.0.0.1", 6));
  for (const dispatcher of [plain, mapped])
    await expect(ask(dispatcher, `http://crm.acme.test:${port}/tasks`)).rejects.toBeInstanceOf(
      DestinationRefused,
    );
  expect(await ask(plain, `http://crm.acme.test:${new URL(beside).port}/`)).toBe("crm");
  expect(seen).toEqual([]);
});

it("asks where a name leads each time, and knocks at nothing it may not reach", async (test) => {
  let knocks = 0;
  const server = createServer((_request, response) => response.end("local")).on(
    "connection",
    () => knocks++,
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  test.onTestFinished(() => void server.close().closeAllConnections());
  const { port } = server.address() as AddressInfo;
  const origin = `http://crm.acme.test:${port}`;
  let answers: { address: string; family: number }[][] = [];
  const away = (here: RegExp) =>
    scoped(
      test,
      safeDispatcher(
        { allowLoopbackHttp: true, allowedHttpOrigins: [origin] } as never,
        (_name, _options, answer) => answer(null, answers.shift()!),
        // Decided by the address alone, as for every port of this computer.
        (url) => here.test(url),
      ),
    );
  const ask = async (dispatcher: Undici.Agent) => {
    const answer = await Undici.request(origin, { dispatcher, headers: { connection: "close" } });
    return answer.body.text();
  };
  const v4 = (address: string) => ({ address, family: 4 });
  const v6 = (address: string) => ({ address, family: 6 });
  const nowhere = await away(/^http:\/\/(127\.|\[::1\]|\[fe80:)/u);
  for (const answer of [
    [v4("127.0.0.1")],
    [v6("::1")],
    [v6("::ffff:127.0.0.1")],
    [v6("fe80::1%lo0")],
    // One of several is enough.
    [v4("10.255.255.1"), v4("127.0.0.1")],
  ]) {
    answers = [answer];
    await expect(ask(nowhere), JSON.stringify(answer)).rejects.toBeInstanceOf(DestinationRefused);
  }
  // Not even a connection, whose success alone would tell which ports are open here.
  expect(knocks).toBe(0);
  // A name that led elsewhere at the first look is asked again at the next.
  const changing = await away(/\[::1\]/u);
  answers = [[v4("127.0.0.1")], [v6("::1")]];
  expect(await ask(changing)).toBe("local");
  await expect(ask(changing)).rejects.toBeInstanceOf(DestinationRefused);
  expect(knocks).toBe(1);
});

it("passes on the app's request and the service's answer, and nothing of the way between", async (test) => {
  const seen: { method: string; url: string; headers: string[]; body: string }[] = [];
  const service = await listen(test, async (request, response) => {
    let body = "";
    for await (const chunk of request) body += String(chunk);
    const headers = Object.keys(request.headers).filter((name) => name !== "host");
    seen.push({ method: request.method!, url: request.url!, headers, body });
    if (request.url === "/broken") {
      response.writeHead(200, { "content-length": "10" }).write("half");
      return void setImmediate(() => response.destroy());
    }
    response.setHeader("set-cookie", ["a=1", "b=2"]);
    // It cannot answer in the host's place.
    response.setHeader(privateFetchHeader, "refused");
    response.writeHead(request.url === "/moved" ? 302 : 201, { location: "http://elsewhere.test" });
    response.end("made");
  });
  const home = await listen(test, (_request, response) => response.end("home"));
  const gone = "http://127.0.0.1:9";
  let given = [service, home, gone];
  const handler = await scoped(
    test,
    privateFetchHandler((app) => (app === "app_crm" ? given : undefined), at(home)),
  );
  const way = await listen(test, (request, response) => void handler(request, response));
  const send = async (
    url: string,
    { app = "app_crm", ...init }: RequestInit & { app?: string } = {},
  ) => {
    const asked = {
      app,
      url,
      headers: ["authorization", "content-type", "connection", "loopback-key"],
    };
    const response = await fetch(way, {
      redirect: "manual",
      ...init,
      headers: {
        ...(init.headers as Record<string, string>),
        "loopback-secret": "the engine's own",
        [privateFetchHeader]: Schema.encodeSync(PrivateFetch)(asked),
      },
    });
    return { response, outcome: response.headers.get(privateFetchHeader) };
  };
  const made = await send(`${service}/v1?q=1&bare`, {
    method: "POST",
    headers: { authorization: "Bearer key", "content-type": "text/plain", "x-other": "way" },
    body: "hello",
  });
  expect(made.outcome).toBe("answered");
  expect([made.response.status, await made.response.text()]).toEqual([201, "made"]);
  expect(made.response.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
  const [first] = seen;
  expect(first).toMatchObject({ method: "POST", url: "/v1?q=1&bare", body: "hello" });
  expect(first!.headers.sort()).toEqual([
    "authorization",
    "connection",
    "content-length",
    "content-type",
  ]);
  // A redirect goes back to the app, whose next request is asked again.
  expect((await send(`${service}/moved`)).response.status).toBe(302);
  await expect(send(`${service}/broken`).then(({ response }) => response.text())).rejects.toThrow();

  const outcome = async (...args: Parameters<typeof send>) => (await send(...args)).outcome;
  expect(await outcome(home)).toBe("refused");
  expect(await outcome(gone)).toBe("failed");
  expect(await outcome(service, { app: "app_other" })).toBe("refused");
  given = [];
  expect(await outcome(service)).toBe("refused");
});
