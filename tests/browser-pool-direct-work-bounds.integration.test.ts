import { expect, it, vi } from "vitest";
import { withTimeout } from "@opensteer/shared/withTimeout";

import {
  before,
  holdResume,
  journey,
  TestRuntimeConnection,
} from "./browser-pool-journey.test-support.js";

import {
  directWork,
  heldPersonTab,
  installClickTarget,
  parkedAfterWork,
  refusalOf,
  text,
} from "./browser-pool-direct-work.test-support.js";

it("clicks a target=_blank link in the person's pooled tab and reaches the popup under the same grant", async () => {
  const { j, work, close, own, origin } = await heldPersonTab("person-popup-click");
  try {
    const result = await work.use(`
      const page = await openPage(${JSON.stringify(own.id)});
      await newPage(${JSON.stringify(origin + "/second")});
      await page.evaluate((url) => {
        const link = document.createElement("a");
        link.id = "popup";
        link.target = "_blank";
        link.href = url;
        link.textContent = "Open popup";
        document.body.prepend(link);
      }, ${JSON.stringify(origin + "/popup")});
      print("before click");
      await page.locator("#popup").click();
      print("after click");
      let popup;
      for (let attempt = 0; !popup && attempt < 20; attempt++) {
        popup = (await pages()).find((tab) => tab.url.endsWith("/popup"));
        if (!popup) await page.waitForTimeout(100);
      }
      if (!popup) throw new Error("The popup was not listed.");
      print({ popup: popup.tabId, title: await (await openPage(popup.tabId)).title() });
    `);
    expect(result.structuredContent, text(result)).toMatchObject({ status: "completed" });
    expect(text(result)).toContain("before click");
    expect(text(result)).toContain("after click");
    const popup = (result.content as { type: string; text: string }[]).find(
      ({ type, text }) => type === "text" && text.startsWith('{"popup":'),
    );
    expect(popup, text(result)).toBeDefined();
    expect(await j.tabs.get(j.task.userId, JSON.parse(popup!.text).popup)).toMatchObject({
      openedBy: "person",
      openerTabId: own.id,
    });
  } finally {
    await close();
  }
});

it.each([false, true])(
  "ends a covered pooled click with its timeout (caught: %s)",
  async (caught) => {
    const { work, close, own, person } = await heldPersonTab("covered-click");
    try {
      const clicks = await installClickTarget(person, true);
      // Timed in the script, so the bound is the click's own, not opening the page or the call.
      const click =
        'const started = performance.now(); try { await p.locator("#click-target").click(' +
        (caught ? "{timeout:800}" : "") +
        "); } finally { print({ clickMs: performance.now() - started }); }";
      const code = caught ? `try { ${click} } catch(e) { print(e.message); }` : click;
      const result = await work.use(`
      const p = await openPage(${JSON.stringify(own.id)});
      print("before click");
      ${code}
    `);
      const timed = (result.content as { type: string; text: string }[]).find(
        ({ type, text }) => type === "text" && text.startsWith('{"clickMs":'),
      );
      expect(timed, text(result)).toBeDefined();
      const clickMs = Math.round(JSON.parse(timed!.text).clickMs);
      expect(await clicks()).toBe(0);
      expect(result.structuredContent, `${clickMs} ms: ${text(result)}`).toMatchObject(
        caught
          ? { status: "completed" }
          : {
              status: "failed",
              error: {
                message: expect.stringContaining(
                  'Timeout 10000ms: <div id="cover"> intercepts pointer events',
                ),
              },
            },
      );
      expect(text(result)).toContain("before click");
      expect(text(result)).toContain("intercepts pointer events");
      // Its own 10 s timeout, never the call's two-minute bound it runs under.
      if (!caught) expect(clickMs).toBeLessThan(10_500);
    } finally {
      await close();
    }
  },
);

it.each(["cleanup", "input", "hit test"] as const)(
  "settles a pooled script with the %s reply withheld",
  async (kind) => {
    const { work, close, own, person, j } = await heldPersonTab("click-reply");
    const withheld = new Set<string>();
    const dropped = Promise.withResolvers<void>();
    let syncRequest: string | undefined;
    let geometryCalls = 0;
    const send = TestRuntimeConnection.prototype.send;
    const emit = TestRuntimeConnection.prototype.emit;
    const sendSpy = vi.spyOn(TestRuntimeConnection.prototype, "send").mockImplementation(function (
      this: TestRuntimeConnection,
      data,
      options,
      callback,
    ) {
      const frame = JSON.parse(data);
      if (frame.type === "cdp.command") {
        const { method, parameters } = frame.command;
        if (kind === "cleanup" && method === "Runtime.evaluate" && parameters.expression === "1")
          syncRequest = frame.requestId;
        if (
          (kind === "cleanup" &&
            method === "Runtime.releaseObjectGroup" &&
            parameters.objectGroup === "withheld") ||
          (kind === "input" &&
            method === "Input.dispatchMouseEvent" &&
            parameters.type === "mouseReleased") ||
          (kind === "hit test" &&
            method === "Runtime.callFunctionOn" &&
            parameters.arguments?.[0]?.value === "geometry" &&
            ++geometryCalls === 2)
        )
          withheld.add(frame.requestId);
      }
      send.call(this, data, options, callback);
    });
    const emitSpy = vi.spyOn(TestRuntimeConnection.prototype, "emit").mockImplementation(function (
      this: TestRuntimeConnection,
      event,
      ...args
    ) {
      if (event === "message" && args[1] === false) {
        const message = JSON.parse(String(args[0]));
        if (message.type === "cdp.result" && withheld.delete(message.requestId)) {
          dropped.resolve();
          return true;
        }
        // Host admission for the awaited read can finish before admission for cleanup.
        // Let the script throw only once Chromium has actually answered cleanup and we dropped it.
        if (message.type === "cdp.result" && message.requestId === syncRequest && syncRequest) {
          void dropped.promise.then(() => emit.call(this, event, ...args));
          return true;
        }
      }
      return emit.call(this, event, ...args);
    });
    try {
      const clicks = await installClickTarget(person, kind === "hit test");
      const code =
        kind === "cleanup"
          ? `void p.cdp("Runtime.releaseObjectGroup", { objectGroup: "withheld" }).catch(() => {});
           await p.js("1");
           throw new Error("the script's own error");`
          : 'await p.locator("#click-target").click({timeout:1500});';
      const running = work.use(`
        const p = await openPage(${JSON.stringify(own.id)});
        print("before the reply");
        ${code}
      `);
      await before(
        withTimeout(dropped.promise, 10_000, {
          timeoutError: () => new Error("Chromium did not send the CDP reply to withhold."),
        }),
        running,
        "The withheld CDP reply",
      );
      const result = await running;
      const status = kind === "cleanup" ? "failed" : "unknown";
      const message = kind === "cleanup" ? "the script's own error" : "Timeout 1500ms";
      expect(await clicks()).toBe(kind === "input" ? 1 : 0);
      expect(result.structuredContent, text(result)).toMatchObject({
        status,
        error: {
          code: kind === "cleanup" ? "failed" : "outcome-unknown",
          message: expect.stringContaining(message),
          ...(kind === "input" ? { method: "Input.dispatchMouseEvent" } : {}),
        },
      });
      expect(text(result)).toContain("before the reply");
      if (kind !== "cleanup") expect(text(result)).toContain("did not confirm its outcome");
      expect(
        await j.database
          .selectFrom("agentOperations")
          .select(["state", "resultSummary"])
          .orderBy("createdAt", "desc")
          .executeTakeFirstOrThrow(),
      ).toMatchObject({
        state: status,
        resultSummary: { scriptError: { message: expect.stringContaining(message) } },
      });
    } finally {
      dropped.resolve();
      emitSpy.mockRestore();
      sendSpy.mockRestore();
      await close();
    }
  },
);

it("tells the agent over MCP that nothing was sent and it may call again when its wake bound runs out", async () => {
  const j = await journey("wake-bound-next", { profile: true });
  try {
    const home = await j.startHome();
    const { session } = await home.service.start({
      ownerId: j.task.userId,
      profileId: j.profile!.id,
    });
    const [tab] = await home.service.savedPages(j.task.userId, session.id);
    if (!tab?.pageBinding) throw new Error("The saved profile has no durable tab.");
    expect(await home.coordinator.tryPark()).toBe("parked");

    const work = await directWork(j, () => home, { executionMs: 1_500 });
    const resume = holdResume(j.controller);
    const call = work.use(`return await (await openPage(${JSON.stringify(tab.id)})).title()`);
    await before(resume.seen, call, "The parked call");
    const result = await call;
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ status: "refused" });
    expect(refusalOf(result)).toMatchObject({
      message: "The pooled browser did not wake in time. Nothing was sent.",
      next: "Nothing was sent. It is safe to call again.",
    });
    resume.allow();
  } finally {
    await j.close();
  }
});

/** Retires the Home's only target for another not yet adopted: the gap of a replaced host. */
const retireForReplacement = (p: Awaited<ReturnType<typeof parkedAfterWork>>) =>
  p.home.service.retirePool(p.j.task.runnerId, "browser-replaced");

/** The call's operation, newest first. */
const latestOperation = (p: Awaited<ReturnType<typeof parkedAfterWork>>) =>
  p.j.database
    .selectFrom("agentOperations")
    .select(["state", "sessionId", "handedOffAt"])
    .orderBy("createdAt", "desc")
    .executeTakeFirstOrThrow();

it("refuses at once, over MCP with its next line, a call on a session of a target retired while it waited", async () => {
  const p = await parkedAfterWork("retired-session-next");
  try {
    const resume = holdResume(p.j.controller);
    // Its tab is a page of the retired target's session: the call ends with that session.
    const call = p.work.useTab(p.read, p.tab.id);
    await before(resume.seen, call, "The tab-targeted call");
    await retireForReplacement(p);
    const result = await call;
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ status: "refused" });
    expect(refusalOf(result)).toMatchObject({
      message: "This browser is not ready. Nothing was sent.",
      next: "Nothing was sent. It is safe to call again.",
    });
    resume.allow();
  } finally {
    await p.j.close();
  }
});

it("ends a call waiting through a replaced host's gap at once with the person's Stop, in its words", async () => {
  const p = await parkedAfterWork("gap-stop");
  try {
    const resume = holdResume(p.j.controller);
    let settled = false;
    const call = p.work.use(p.read).finally(() => {
      settled = true;
    });
    await before(resume.seen, call, "The profile call");
    await retireForReplacement(p);
    // It follows: no next target yet, so it waits, nothing handed off.
    expect(await latestOperation(p)).toMatchObject({ handedOffAt: null });
    expect(settled).toBe(false);
    await p.work.sessions.stopSession({
      ownerUserId: p.j.task.userId,
      sessionId: (await latestOperation(p)).sessionId,
      threadId: p.taskId,
    });
    const result = await call;
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("stopped");
    expect(text(result)).not.toContain("did not wake in time");
    resume.allow();
  } finally {
    await p.j.close();
  }
});

it("ends a call waiting through a replaced host's gap at once with the person's Disconnect", async () => {
  const p = await parkedAfterWork("gap-disconnect");
  try {
    const resume = holdResume(p.j.controller);
    let settled = false;
    const call = p.work
      .use(p.read)
      .catch((error: unknown) => error)
      .finally(() => {
        settled = true;
      });
    await before(resume.seen, call, "The profile call");
    await retireForReplacement(p);
    expect(await latestOperation(p)).toMatchObject({ handedOffAt: null });
    expect(settled).toBe(false);
    await p.connection.revoke(p.work.agent.id);
    await p.j.store.driveConnectionCleanups();
    // Its end, never a wake refusal at its bound: Disconnect ends the wait itself.
    expect(JSON.stringify(await call)).not.toContain("did not wake in time");
    const [row] = (await p.connection.list()).filter(({ id }) => id === p.work.agent.id);
    expect(row).toMatchObject({ state: "stopped" });
    resume.allow();
  } finally {
    await p.j.close();
  }
});

it("today: settles unknown, and never replays, a command already sent when its target is retired for another", async () => {
  const j = await journey("retired-in-flight", { profile: true });
  try {
    const home = await j.startHome();
    const { session } = await home.service.start({
      ownerId: j.task.userId,
      profileId: j.profile!.id,
    });
    const [tab] = await home.service.savedPages(j.task.userId, session.id);
    if (!tab?.pageBinding) throw new Error("The saved profile has no durable tab.");
    const page = await j.draft();
    const work = await directWork(j, () => home);
    const bound = await work.use(`globalThis.page = await openPage(${JSON.stringify(tab.id)});`);
    expect(bound.isError, text(bound)).not.toBe(true);
    const sent = async () =>
      (
        await page.cdp.send<{ result: { value?: number } }>("Runtime.evaluate", {
          expression: "window.__sent ?? 0",
          returnByValue: true,
        })
      ).result.value;
    const hanging = work.use(
      `return await page.js("(window.__sent = (window.__sent ?? 0) + 1, new Promise(() => {}))")`,
    );
    await vi.waitFor(async () => expect(await sent()).toBe(1));
    const operations = () =>
      j.database.selectFrom("agentOperations").select(["id", "state", "outcome"]).execute();
    const before = (await operations()).length;
    await home.service.retirePool(j.task.runnerId, "browser-replaced");
    // Sent to the retired target: unknown, recorded once, and never carried anywhere else.
    expect((await hanging).structuredContent).toMatchObject({ status: "unknown" });
    const after = await operations();
    expect(after.length).toBe(before);
    expect(after.filter(({ state }) => state === "unknown")).toHaveLength(1);
    expect(after.filter(({ state }) => state === "handed-off")).toHaveLength(0);
  } finally {
    await j.close();
  }
});
