import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ModelSelectionSchema, type RunId, type ThreadId } from "@opensteer/core";
import { HarnessRegistry } from "@opensteer/harness";
import { CodexHarnessDriver } from "@opensteer/harness-codex";
import { createHttpHostApiClient } from "@opensteer/client/host-api";
import { apiVersionHeaders } from "@opensteer/deployment-authority";
import { PersonalSettingsViewSchema } from "@opensteer/protocol";
import { parseCaptureJsonl } from "@opensteer/shared/test-support/captureJsonl";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startPersonalVertical } from "../runtime/personal-vertical.test-support.js";
import type { VerticalStack } from "./vertical-stack.test-support.js";

/*
 * Apps that have not updated yet, on this Home. An API 80 app opens a task and then sends the first
 * message, as `0.2.20` does. An API 81 app sends both at once: a first message and its retry are one
 * task and one Run, even when the first reply is lost. The versions are written out: published apps
 * don't change with this tree.
 */
const databaseUrl = process.env.OPENSTEER_TEST_DATABASE_URL;
// It needs a database, which the integration runner provides.
const integration = databaseUrl ? describe : describe.skip;
const fakeCodex = fileURLToPath(
  new URL(
    "../../../../packages/harness-codex/src/test-fixtures/fake-codex-app-server.mjs",
    import.meta.url,
  ),
);
const selection = (effort: string) =>
  ModelSelectionSchema.parse({ modelId: "gpt-5.6-sol", options: { effort }, providerId: "openai" });

integration("A released app on this Home", () => {
  let stack: VerticalStack | undefined;
  afterEach(async () => {
    await stack?.close();
    stack = undefined;
  });

  it.each([80, 81])(
    "opens a task, talks in it, changes its model and starts fresh on API %i",
    { timeout: 120_000 },
    async (version) => {
      const captureFile = join(await mkdtemp(join(tmpdir(), "released-app-")), "capture.jsonl");
      const active = (stack = await startPersonalVertical({
        catalogTimeoutMs: 30_000,
        databaseUrl: databaseUrl!,
        harnessInstance: {
          config: {},
          driverKind: "codex",
          sourceId: "openai",
          stateKind: "isolated",
        },
        harnesses: () => {
          const registry = new HarnessRegistry();
          registry.registerDriver(
            new CodexHarnessDriver({
              launch: {
                arguments: [fakeCodex, "--scenario=vertical", `--capture=${captureFile}`],
                executable: process.execPath,
              },
            }),
          );
          return registry;
        },
        runTimeoutMs: 60_000,
      }));
      const { origin } = active.hostOrigin;
      const signedIn = { cookie: active.sessionCookie, origin };
      const app = createHttpHostApiClient({
        baseUrl: active.hostOrigin,
        fetch: (url, init) =>
          fetch(url, {
            ...init,
            headers: { ...Object.fromEntries(new Headers(init?.headers)), ...signedIn },
          }),
        onAuthenticationRequired: () => {
          throw new Error("Personal session expired");
        },
        personalVersion: version,
      });
      // API 80 read the same settings object without the new field, ignoring unknown keys.
      const settings = await app["resources.detail.get"]({ kind: "settings" });
      if (!settings.ok || settings.data.data.kind !== "settings")
        throw new Error("Missing settings");
      const releasedSettings = PersonalSettingsViewSchema.unwrap().omit({ aiSetup: true });
      const current = settings.data.data.settings;
      expect(current?.aiSetup).toBe("done");
      const previous = releasedSettings.parse(current);
      expect(previous.ownerId).toBe(current?.ownerId);
      expect(previous).not.toHaveProperty("aiSetup");

      const dispatch = async <Type extends string>(
        command: { readonly type: Type } & Readonly<Record<string, unknown>>,
      ) => {
        const answer = await app["commands.dispatch"](command as never);
        if (!answer.ok) throw new Error(`${command.type}: ${JSON.stringify(answer.error)}`);
        return answer.data as Extract<typeof answer.data, { readonly type: Type }>;
      };

      const execution = {
        accessMode: "full-access",
        harnessInstanceId: active.harnessInstanceId,
        modelSelection: selection("low"),
      };
      const create = {
        environmentId: active.environmentId,
        idempotencyKey: randomUUID(),
        title: "First question",
        ...(version === 80
          ? { type: "thread.create" as const, generateTitle: true, ...execution }
          : {
              type: "thread.start" as const,
              content: [{ type: "text", text: "First question" }],
              execution,
            }),
      };
      const opened = await dispatch(create);
      expect(opened.wasDuplicate).toBe(false);
      const threadId = opened.thread.id;
      expect(await dispatch(create)).toMatchObject({
        thread: { id: threadId },
        wasDuplicate: true,
      });
      const say = async (text: string) => {
        const sent = await dispatch({
          type: "thread.sendMessage" as const,
          content: [{ type: "text", text }],
          idempotencyKey: randomUUID(),
          threadId,
        });
        await ended(active, sent.run!.id);
        return sessionOf(active, threadId);
      };
      if ("run" in opened) await ended(active, opened.run!.id);
      const first = await ("run" in opened ? sessionOf(active, threadId) : say("First question"));
      expect(await say("Second question")).toBe(first);

      const update = {
        type: "thread.execution.update" as const,
        harnessInstanceId: active.harnessInstanceId,
        modelSelection: selection("high"),
        threadId,
      };
      await dispatch({ ...update, idempotencyKey: randomUUID() });
      expect(await say("Third question")).toBe(first);

      // Start fresh, against the session the app shows.
      await dispatch({
        ...update,
        continuation: { expectedProviderSessionId: first },
        idempotencyKey: randomUUID(),
      });
      expect(await say("Fourth question")).not.toBe(first);
      const turns = parseCaptureJsonl<{ method?: string; params?: { effort?: string } }>(
        await readFile(captureFile, "utf8"),
      ).filter(({ method }) => method === "turn/start");
      expect(turns.map(({ params }) => params?.effort).slice(-2)).toEqual(["high", "high"]);

      const waiting = await app["attention.get"]({});
      expect(waiting).toMatchObject({ ok: true, data: { needsYou: 0 } });
      expect(await app["needsYou.get"]({ limit: 50 })).toMatchObject({
        ok: true,
        data: { count: 0, entries: [], window: { hasMore: false, nextBefore: null } },
      });
      const shell = await app["personal.shell.get"]({});
      expect(shell).toMatchObject({
        ok: true,
        data: { attention: [], attentionHasMore: false, counts: { needsYouCount: 0 } },
      });
      if (version !== 80) return;

      // What this tree's client no longer sends, as that app writes it.
      const headers = {
        ...apiVersionHeaders(version),
        ...signedIn,
        "content-type": "application/json",
      };
      const picture = join(active.agentHome.path, "red.png");
      await mkdir(active.agentHome.path, { recursive: true });
      await writeFile(
        picture,
        await sharp({ create: { width: 24, height: 16, channels: 3, background: "#ff0000" } })
          .png()
          .toBuffer(),
      );
      const images = await fetch(new URL("/v1/rpc/asset.urls", origin), {
        body: JSON.stringify({ assets: [{ path: picture, variant: "preview" }], threadId }),
        headers,
        method: "POST",
      });
      const {
        data: { assets },
      } = (await images.json()) as { data: { assets: { status: string; url: string }[] } };
      expect(assets).toMatchObject([
        { status: "ok", mediaType: expect.stringMatching(/^image\//u) },
      ]);
      const shown = await fetch(new URL(assets[0]!.url, origin), { headers });
      expect((await sharp(Buffer.from(await shown.arrayBuffer())).metadata()).width).toBe(24);
      // A call retired since is one missing feature, not an app that can't connect.
      const retired = await fetch(new URL("/v1/rpc/integrations.get?input=%7B%7D", origin), {
        headers,
      });
      expect(await retired.json()).toMatchObject({ ok: false, error: { reason: "unsupported" } });
    },
  );
});

const ended = (active: VerticalStack, runId: RunId) =>
  vi.waitFor(
    async () =>
      expect(
        await active.host.store.database
          .selectFrom("runs")
          .select(["status", "failure"])
          .where("id", "=", runId)
          .executeTakeFirstOrThrow(),
      ).toEqual({ failure: null, status: "completed" }),
    { interval: 100, timeout: 30_000 },
  );

const sessionOf = async (active: VerticalStack, threadId: ThreadId) =>
  (
    await active.host.store.database
      .selectFrom("providerSessions")
      .select("id")
      .where("threadId", "=", threadId)
      .where("active", "=", true)
      .executeTakeFirstOrThrow()
  ).id;
