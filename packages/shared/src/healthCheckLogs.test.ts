import Fastify from "fastify";
import { expect, it } from "vitest";
import { HealthCheckLogController } from "./healthCheckLogs.js";

it("logs a health check only when it fails, and every other request as before", async () => {
  const lines: Record<string, unknown>[] = [];
  let ready = true;
  const app = Fastify({
    logger: { stream: { write: (line: string) => void lines.push(JSON.parse(line)) } },
    logController: new HealthCheckLogController(["/healthz", "/ready"], {
      disableRequestLogging: (request) => request.headers.host === "app.example",
    }),
  });
  app.get("/healthz", async () => {
    if (!ready) throw new Error("broken");
    return { ok: true };
  });
  app.get("/ready", async (_request, reply) => reply.code(ready ? 200 : 503).send({ ok: ready }));
  app.get("/tasks", async () => []);
  app.get("/pages/:ticket", async (_request, reply) => reply.code(403).send({}));
  const logged = async (url: string, options: { host?: string; method?: "GET" | "HEAD" } = {}) => {
    lines.length = 0;
    const { host = "home.example", method = "GET" } = options;
    await app.inject({ method, url, headers: { host } });
    return lines.map(({ msg }) => msg);
  };

  expect(await logged("/healthz")).toEqual([]);
  expect(await logged("/ready?from=gateway")).toEqual([]);
  expect(await logged("/tasks")).toEqual(["incoming request", "request completed"]);
  // A refused one names its route in the last line, the only one a longer log keeps of it, and
  // nothing of what the address carried.
  expect(await logged("/pages/secret?ticket=secret")).toEqual([
    "incoming request",
    "request completed",
  ]);
  const { req, ...refused } = lines[1]!;
  expect(req).toBeUndefined();
  expect(refused).toMatchObject({
    level: 30,
    method: "GET",
    route: "/pages/:ticket",
    res: { statusCode: 403 },
    responseTime: expect.any(Number),
  });
  expect(JSON.stringify(refused)).not.toContain("secret");
  expect(await logged("/missing")).toContain("request completed");
  expect(lines.at(-1)).toMatchObject({ method: "GET", res: { statusCode: 404 } });
  expect(await logged("/pages/secret", { host: "app.example" })).toEqual([]);
  expect(await logged("/healthz", { method: "HEAD" })).toEqual([]);
  expect(await logged("/tasks", { host: "app.example" })).toEqual([]);

  ready = false;
  // An answer that says "not ready" throws nothing, so only this line tells of it.
  expect(await logged("/ready")).toEqual(["health check failed"]);
  expect(lines[0]).toMatchObject({ level: 40, req: { url: "/ready" }, res: { statusCode: 503 } });
  expect(await logged("/healthz")).toEqual(["broken", "health check failed"]);
  // An app's own address may carry a ticket: nothing about it is logged, a failure neither.
  expect(await logged("/ready?ticket=secret", { host: "app.example" })).toEqual([]);

  ready = true;
  expect(await logged("/ready")).toEqual([]);
  await app.close();
});
