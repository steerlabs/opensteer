import { ModelSelectionSchema, createId } from "@opensteer/core";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import { apiVersionHeaders, hostApiVersion } from "@opensteer/deployment-authority";
import { expectedMutationSessionHeader } from "@opensteer/protocol";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { expect, it } from "vitest";
import WebSocket from "ws";
import {
  connectCallerMachine,
  startPrivateMachineHost,
  type PrivateMachineHost,
} from "../runtime/private-machine-host.test-support.js";

/*
 * A message sent on the live socket is accepted once, whatever happens to its answer: the app sends
 * it again under the same key when the connection dies, and never knows which copy arrived.
 */

interface Frame {
  readonly type: string;
  readonly [key: string]: unknown;
}

async function phone(
  host: PrivateMachineHost,
  options: { readonly asks: boolean; readonly headers?: Readonly<Record<string, string>> },
) {
  const url = new URL("/v1/realtime", host.origin);
  url.protocol = "ws:";
  if (options.asks) url.searchParams.set("opensteer_sends", "1");
  const socket = new WebSocket(url, {
    headers: {
      ...apiVersionHeaders(),
      cookie: host.ownerHeaders.cookie!,
      origin: host.origin.origin,
      ...options.headers,
    },
  });
  const frames: Frame[] = [];
  let ended: Error | undefined;
  let news = Promise.withResolvers<void>();
  const tell = () => {
    news.resolve();
    news = Promise.withResolvers<void>();
  };
  socket.on("message", (raw) => {
    frames.push(JSON.parse(raw.toString()) as Frame);
    tell();
  });
  socket.on("close", (code, reason) => {
    ended = new Error(`The Home closed the socket: ${code} ${reason.toString()}`);
    tell();
  });
  socket.on("error", (error) => {
    ended ??= error;
    tell();
  });
  const read = (predicate: (frame: Frame) => boolean, purpose: string) =>
    withTimeout(
      (async () => {
        for (;;) {
          const found = frames.find(predicate);
          if (found) return found;
          if (ended) throw ended;
          await news.promise;
        }
      })(),
      5_000,
      { timeoutError: () => new Error(purpose) },
    );
  await withTimeout(new Promise((resolve) => socket.once("open", resolve)), 5_000, {
    timeoutError: () => new Error("The socket did not open"),
  });
  const send = (frame: object) => socket.send(JSON.stringify(frame));
  send({
    type: "client.attach",
    apiVersion: hostApiVersion,
    generation: 1,
    interests: [],
    installed: {},
  });
  await read((frame) => frame.type === "host.synchronized", "The socket did not synchronize");
  return {
    socket,
    frames,
    send,
    read,
    /** Sends one command and returns its frame's id. */
    command(command: object, extra: object = {}) {
      const id = crypto.randomUUID();
      send({ type: "client.send", id, command, ...extra });
      return id;
    },
    async answer(id: string) {
      const frame = await read(
        (value) => value.type === "host.send.result" && value.id === id,
        "The Home did not answer the message",
      );
      return {
        status: frame.status,
        body: JSON.parse(String(frame.body)) as {
          ok: boolean;
          data?: { message: { id: string }; wasDuplicate: boolean };
          error?: { reason?: string };
        },
      };
    },
  };
}

async function withHome(
  run: (home: {
    host: PrivateMachineHost;
    message: (key: string, text?: string) => object;
    connect: (
      asks?: boolean,
      headers?: Readonly<Record<string, string>>,
    ) => ReturnType<typeof phone>;
    /** What the Home holds of this task: its messages and the Runs they started. */
    held: () => Promise<{ messages: number; runs: number }>;
  }) => Promise<void>,
) {
  const database = await cloneTestDatabase("host");
  const sockets: WebSocket[] = [];
  let host: PrivateMachineHost | undefined;
  let caller: Awaited<ReturnType<typeof connectCallerMachine>> | undefined;
  try {
    host = await startPrivateMachineHost(database.url);
    const home = host;
    caller = await connectCallerMachine(home, {
      name: "Sends",
      token: home.hostingRunnerEnrollmentToken,
    });
    const { thread } = await home.store.createThread({
      createdBy: home.ownerId,
      environmentId: caller.environmentId,
      harnessInstanceId: caller.harnessInstanceId,
      idempotencyKey: createId("request"),
      modelSelection: ModelSelectionSchema.parse({
        modelId: "gpt-5.6-sol",
        providerId: "openai",
        options: { effort: "low" },
      }),
      title: "Sent on the socket",
    });
    await run({
      host: home,
      message: (idempotencyKey, text = "Once, please") => ({
        type: "thread.sendMessage",
        threadId: thread.id,
        content: [{ type: "text", text }],
        idempotencyKey,
      }),
      connect: async (asks = true, headers = {}) => {
        const peer = await phone(home, { asks, headers });
        sockets.push(peer.socket);
        return peer;
      },
      held: async () => {
        const count = async (table: "messages" | "runs") => {
          const rows = await home.store.database
            .selectFrom(table)
            .select("id")
            .where("threadId", "=", thread.id)
            .execute();
          return rows.length;
        };
        return { messages: await count("messages"), runs: await count("runs") };
      },
    });
  } finally {
    for (const socket of sockets) socket.terminate();
    try {
      await caller?.close();
      await host?.close();
    } finally {
      await database.drop();
    }
  }
}

it("takes a message on the live socket and answers as HTTP does", async () => {
  await withHome(async ({ connect, message, held }) => {
    const app = await connect();
    // Said before the socket is ready, so the first message already knows its way.
    expect(app.frames.findIndex(({ type }) => type === "host.sends")).toBe(0);
    const answer = await app.answer(app.command(message("first")));
    expect(answer).toMatchObject({
      status: 200,
      body: { ok: true, data: { wasDuplicate: false } },
    });
    expect(await held()).toEqual({ messages: 1, runs: 1 });
  });
});

it("accepts a message once when its answer is lost and the app sends it again", async () => {
  await withHome(async ({ connect, message, held }) => {
    const lost = await connect();
    const first = await lost.answer(lost.command(message("lost-answer")));
    lost.socket.terminate();
    // Killed or reconnected, the app knows no more than its key.
    const again = await connect();
    const second = await again.answer(again.command(message("lost-answer")));
    expect(second).toMatchObject({ status: 200, body: { data: { wasDuplicate: true } } });
    expect(second.body.data!.message.id).toBe(first.body.data!.message.id);
    expect(await held()).toEqual({ messages: 1, runs: 1 });
  });
});

it("keeps a message whose connection dies right after it was sent, exactly once", async () => {
  await withHome(async ({ connect, message, held }) => {
    const dying = await connect();
    dying.command(message("cut-off"));
    // The bytes leave with the close; nobody hears the answer.
    dying.socket.close();
    const again = await connect();
    const answer = await again.answer(again.command(message("cut-off")));
    expect(answer.status).toBe(200);
    expect(await held()).toEqual({ messages: 1, runs: 1 });
  });
});

it("changes nothing when the first copy arrives after the second", async () => {
  await withHome(async ({ connect, message, held }) => {
    const [old, fresh] = await Promise.all([connect(), connect()]);
    const second = await fresh.answer(fresh.command(message("late-first")));
    const first = await old.answer(old.command(message("late-first")));
    expect(second.body.data!.wasDuplicate).toBe(false);
    expect(first.body.data).toMatchObject({
      wasDuplicate: true,
      message: { id: second.body.data!.message.id },
    });
    expect(await held()).toEqual({ messages: 1, runs: 1 });
  });
});

it("accepts one of two copies that arrive together", async () => {
  await withHome(async ({ connect, message, held }) => {
    const [one, other] = await Promise.all([connect(), connect()]);
    const ids = [one.command(message("together")), other.command(message("together"))] as const;
    const answers = await Promise.all([one.answer(ids[0]), other.answer(ids[1])]);
    expect(answers.map(({ status }) => status)).toEqual([200, 200]);
    expect(answers.map(({ body }) => body.data!.wasDuplicate).sort()).toEqual([false, true]);
    expect(await held()).toEqual({ messages: 1, runs: 1 });
  });
});

it("keeps both messages of two phones of one person", async () => {
  await withHome(async ({ connect, message }) => {
    const [one, other] = await Promise.all([connect(), connect()]);
    const ids = [
      one.command(message("phone-one", "From the train")),
      other.command(message("phone-two", "From the sofa")),
    ] as const;
    const answers = await Promise.all([one.answer(ids[0]), other.answer(ids[1])]);
    expect(answers.map(({ body }) => body.data?.wasDuplicate)).toEqual([false, false]);
    expect(new Set(answers.map(({ body }) => body.data!.message.id)).size).toBe(2);
  });
});

it("refuses a message of another sign-in and stores nothing", async () => {
  await withHome(async ({ connect, message, held }) => {
    const app = await connect();
    const id = app.command(message("other-login"), { expectedSessionId: createId("authSession") });
    expect(await app.answer(id)).toMatchObject({
      status: 403,
      body: { ok: false, error: { reason: "session-changed" } },
    });
    expect(await held()).toEqual({ messages: 0, runs: 0 });
  });
});

it("tells an app that did not ask nothing new, and still takes its message over HTTP", async () => {
  await withHome(async ({ host, connect, message, held }) => {
    const older = await connect(false);
    expect(older.frames.filter(({ type }) => type.startsWith("host.send"))).toEqual([]);
    const sent = await host.runtime.app.inject({
      method: "POST",
      url: "/v1/rpc/commands.dispatch",
      headers: { ...host.ownerHeaders, ...apiVersionHeaders() },
      payload: message("over-http"),
    });
    expect(sent.statusCode, sent.body).toBe(200);
    // The same message on the other road is still the same message.
    const app = await connect();
    const answer = await app.answer(app.command(message("over-http")));
    expect(answer.body.data!.wasDuplicate).toBe(true);
    expect(await held()).toEqual({ messages: 1, runs: 1 });
  });
});

it.each(["signed out", "access lost without a word"] as const)(
  "takes no second copy once the person is %s, and keeps the first if it had arrived",
  async (ending) => {
    await withHome(async ({ host, connect, message, held }) => {
      const [first, second] = await Promise.all([connect(), connect()]);
      expect((await first.answer(first.command(message("arrived")))).status).toBe(200);
      if (ending === "signed out") {
        const left = await host.runtime.app.inject({
          method: "POST",
          url: "/v1/rpc/auth.signOut",
          headers: { ...host.ownerHeaders, ...apiVersionHeaders() },
          payload: {},
        });
        expect(left.statusCode, left.body).toBe(200);
      } else await host.store.database.deleteFrom("authSessions").execute();
      // The copy of the message that arrived, and one of a message that had not.
      for (const key of ["arrived", "never-arrived"]) {
        const refused = await (async () => second.answer(second.command(message(key))))().catch(
          (error: unknown) => error,
        );
        // Either the socket is gone, or the door says so.
        if (!(refused instanceof Error)) expect(refused).toMatchObject({ status: 401 });
      }
      expect(await held()).toEqual({ messages: 1, runs: 1 });
    });
  },
);

it("stops a Run once when the answer to Stop is lost and Stop arrives again", async () => {
  await withHome(async ({ host, connect, message }) => {
    const lost = await connect();
    expect((await lost.answer(lost.command(message("to-stop")))).status).toBe(200);
    const run = await host.store.database
      .selectFrom("runs")
      .select(["id", "threadId"])
      .executeTakeFirstOrThrow();
    const stop = {
      type: "run.interrupt",
      threadId: run.threadId,
      runId: run.id,
      idempotencyKey: "one-press",
    };
    expect((await lost.answer(lost.command(stop))).status).toBe(200);
    lost.socket.terminate();
    const again = await connect();
    // By now the Run may have ended: the same press is still answered, not refused.
    expect(await again.answer(again.command(stop))).toMatchObject({
      status: 200,
      body: { ok: true, data: { wasDuplicate: true } },
    });
    const stops = await host.store.database
      .selectFrom("commands")
      .select("id")
      .where("type", "=", "run.interrupt")
      .execute();
    expect(stops).toHaveLength(1);
  });
});

it("reads a message's own facts from the message, never from the connection's start", async () => {
  await withHome(async ({ connect, message, held }) => {
    const app = await connect(true, {
      [expectedMutationSessionHeader]: createId("authSession"),
    });
    expect((await app.answer(app.command(message("own-facts")))).status).toBe(200);
    expect(await held()).toEqual({ messages: 1, runs: 1 });
  });
});

it("ends a connection that sends more at once than an app does", async () => {
  await withHome(async ({ connect, message }) => {
    const app = await connect();
    const closed = new Promise<number>((resolve) => app.socket.once("close", resolve));
    for (let index = 0; index < 40; index++) app.command(message(`flood-${index}`));
    expect(
      await withTimeout(closed, 5_000, { timeoutError: () => new Error("Nothing was limited") }),
    ).toBe(4009);
  });
});
