import Fastify from "fastify";
import { expect, it } from "vitest";
import { HealthCheckLogController } from "./healthCheckLogs.js";

it("logs a health check only when it fails, and every other request as before", async () => {
  const lines: Record<string, unknown>[] = [];
  let ready = true;
  const app = Fastify({
    logger: { stream: { write: (line: string) => void lines.push(JSON.parse(line)) } },
    logController: new HealthCheckLogController(["/healthz", "/ready"], {
      disableRequestLogging: (request) => request.url === "/private",
    }),
  });
  app.get("/healthz", async () => {
    if (!ready) throw new Error("broken");
    return { ok: true };
  });
  app.get("/ready", async (_request, reply) => reply.code(ready ? 200 : 503).send({ ok: ready }));
  app.get("/tasks", async () => []);
  app.get("/private", async () => []);
  const logged = async (url: string) => {
    lines.length = 0;
    await app.inject({ method: "GET", url });
    return lines.map(({ msg }) => msg);
  };

  expect(await logged("/healthz")).toEqual([]);
  expect(await logged("/ready?from=gateway")).toEqual([]);
  expect(await logged("/tasks")).toEqual(["incoming request", "request completed"]);
  expect(await logged("/private")).toEqual([]);

  ready = false;
  // An answer that says "not ready" throws nothing, so only this line tells of it.
  expect(await logged("/ready")).toEqual(["health check failed"]);
  expect(lines[0]).toMatchObject({ level: 40, req: { url: "/ready" }, res: { statusCode: 503 } });
  expect(await logged("/healthz")).toEqual(["broken", "health check failed"]);

  ready = true;
  expect(await logged("/ready")).toEqual([]);
  await app.close();
});
