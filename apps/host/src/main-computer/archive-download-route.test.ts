import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { OpensteerError, type RunnerId, type UserId } from "@opensteer/core";
import { installHostHttpBoundary } from "../server/host-http-boundary.js";
import { prepareAgentHomeCopy } from "../transfer/agent-home-handover.js";
import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import {
  archiveDownloadFilename,
  archiveDownloadPath,
  registerArchiveDownload,
} from "./archive-download-route.js";

const owner = "usr_owner" as UserId;
const apps: ReturnType<typeof Fastify>[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

function server(exports: { quiesced?: boolean }[] = [], options: { readonly main?: boolean } = {}) {
  const app = Fastify();
  apps.push(app);
  const sessions: Record<string, UserId> = {
    "Bearer owner": owner,
    "Bearer guest": "usr_guest" as UserId,
  };
  const seen: { mutation?: boolean }[] = [];
  registerArchiveDownload(
    app,
    {
      authenticateSession: async (headers, options) => {
        seen.push(options ?? {});
        const user = sessions[String(headers.authorization)];
        if (!user) throw new OpensteerError({ code: "unauthorized", message: "Sign in" });
        return { user: { id: user } } as never;
      },
    },
    async (userId) => {
      if (userId !== owner)
        throw new OpensteerError({ code: "forbidden", message: "The personal owner is required." });
    },
    async () => options.main ?? true,
    async (output) => {
      exports.push({ quiesced: false });
      await pipeline(Readable.from([Buffer.from("archive-bytes")]), output);
    },
    () => new Date("2026-12-07T23:30:00.000Z"),
  );
  app.setErrorHandler((error, _request, reply) => {
    const code = (error as OpensteerError).code;
    void reply
      .status(
        code === "unauthorized"
          ? 401
          : code === "forbidden"
            ? 403
            : code === "conflict"
              ? 409
              : 500,
      )
      .send({ error: { code, reason: (error as OpensteerError).reason } });
  });
  return { app, seen };
}

describe("the Opensteer archive download", () => {
  it("streams the plain archive to the signed-in owner with a dated filename", async () => {
    const exports: { quiesced?: boolean }[] = [];
    const { app, seen } = server(exports);
    const response = await app.inject({
      method: "POST",
      url: archiveDownloadPath,
      headers: { authorization: "Bearer owner" },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-disposition"]).toBe(
      'attachment; filename="opensteer-2026-12-07.tar.gz"',
    );
    expect(response.headers["content-type"]).toBe("application/gzip");
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.body).toBe("archive-bytes");
    expect(exports).toHaveLength(1);
    expect(seen).toEqual([{ mutation: true }]);
  });

  it("refuses anyone not signed in as the owner, before anything is exported", async () => {
    const exports: { quiesced?: boolean }[] = [];
    const { app } = server(exports);
    expect((await app.inject({ method: "POST", url: archiveDownloadPath })).statusCode).toBe(401);
    expect(
      (
        await app.inject({
          method: "POST",
          url: archiveDownloadPath,
          headers: { authorization: "Bearer guest" },
        })
      ).statusCode,
    ).toBe(403);
    expect(exports).toEqual([]);
  });

  it("refuses on a Host Opensteer moved away from, before exporting", async () => {
    const exports: { quiesced?: boolean }[] = [];
    const { app } = server(exports, { main: false });
    const response = await app.inject({
      method: "POST",
      url: archiveDownloadPath,
      headers: { authorization: "Bearer owner" },
    });
    expect(response.statusCode).toBe(409);
    expect(exports).toEqual([]);
  });

  it("names the file by the day it was written", () => {
    expect(archiveDownloadFilename(new Date("2027-01-02T00:00:00.000Z"))).toBe(
      "opensteer-2027-01-02.tar.gz",
    );
  });

  it("refuses GET requests and connected agent tokens before exporting", async () => {
    const exports: { quiesced?: boolean }[] = [];
    const { app } = server(exports);
    expect((await app.inject({ method: "GET", url: archiveDownloadPath })).statusCode).toBe(404);
    expect(
      (
        await app.inject({
          method: "POST",
          url: archiveDownloadPath,
          headers: { authorization: "Bearer ost_mcp_agent_token" },
        })
      ).statusCode,
    ).toBe(401);
    expect(exports).toEqual([]);
  });

  it.each([
    {
      code: "conflict",
      reason: "workspace-stopped",
      message: "Linux was stopped manually. Start it in Cloud Computer settings.",
    },
    {
      code: "runner_offline",
      reason: "workspace-wake-notice",
      message: "Traffic limit reached. This computer rests until 2027-01-08 00:00 UTC.",
    },
    {
      code: "runner_offline",
      reason: "workspace-wake-notice",
      message: "This computer is paused.",
    },
    { code: "runner_offline", reason: "other", message: "Private diagnostic" },
  ] as const)(
    "reports only confirmed wake refusals before the first archive byte ($message)",
    async (failure) => {
      const app = Fastify();
      apps.push(app);
      installHostHttpBoundary(app);
      registerArchiveDownload(
        app,
        { authenticateSession: async () => ({ user: { id: owner } }) as never },
        async () => undefined,
        async () => true,
        async () =>
          prepareAgentHomeCopy(
            { identityForRunner: () => undefined, isAgentHomeReady: () => false },
            "run_linux" as RunnerId,
            new AbortController().signal,
            async () => {
              throw new OpensteerError(failure);
            },
          ),
      );
      const response = await app.inject({ method: "POST", url: archiveDownloadPath });
      if (failure.reason === "other") {
        expect(response.statusCode).toBe(500);
        expect(response.body).not.toMatch(/Private diagnostic|stopped|paused|UTC/u);
        return;
      }
      expect(response.statusCode).toBe(409);
      expect(response.headers["content-type"]).toContain("application/json");
      expect(response.headers["content-disposition"]).toBeUndefined();
      expect(response.headers["cache-control"]).toBe("no-store");
      const { error } = response.json<{ error: { code: string; message: string } }>();
      expect(error.code).toBe("conflict");
      expect(error.message).toContain(failure.message);
      expect(error.message).toContain("saved files");
      expect(error.message).toContain("download");
      if (!failure.message.includes("UTC")) expect(error.message).not.toContain("UTC");
    },
  );

  it("handles an immediate export failure without an uncaught stream error", async () => {
    const app = Fastify();
    apps.push(app);
    registerArchiveDownload(
      app,
      {
        authenticateSession: async () => ({ user: { id: owner } }) as never,
      },
      async () => undefined,
      async () => true,
      async () => {
        throw new Error("pg_dump unavailable");
      },
    );
    app.setErrorHandler((_error, _request, reply) => {
      void reply.status(500).send({});
    });
    const response = await app.inject({ method: "POST", url: archiveDownloadPath });
    expect(response.statusCode).toBe(500);
  });
});
