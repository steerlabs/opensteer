import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it, vi } from "vitest";
import { standardCdpEndpoint } from "../apps/host/src/browser/standard-cdp-endpoint.test-support.js";
import { BrowserAttachTicketSigner } from "../apps/host/src/browser/browser-ticket.js";
import { TabService } from "../apps/host/src/tabs/tab-service.js";
import { operationRow } from "../packages/client/src/host/agent-work.js";

import { listAgentOperations } from "../packages/database/src/agent-session-store.js";

import { OpensteerError } from "../packages/core/src/index.js";

import { type TabRecord } from "../packages/database/src/index.js";
import { before, holdResume, journey } from "./browser-pool-journey.test-support.js";

import {
  directWork,
  liveTask,
  pagesSite,
  parkedAfterWork,
  parkedEffects,
  personTabs,
  row,
  sessionOf,
  tabClosedSentence,
  tabOf,
  text,
  type Journey,
} from "./browser-pool-direct-work.test-support.js";

it("records refused a tab-targeted call the Home refused after its hand-off, before any command", async () => {
  const p = await parkedAfterWork("handed-off-refused");
  try {
    // Every check up to the hand-off reads the tab as it was; the execute's own check after it
    // sees the tab changed, so nothing is sent.
    p.work.changeTabs(async (tab) => {
      const latest = await p.j.database
        .selectFrom("agentOperations")
        .select("handedOffAt")
        .where("tool", "=", "browser_connect")
        .executeTakeFirst();
      return latest?.handedOffAt ? { ...tab, generation: tab.generation + 1 } : tab;
    });
    const result = await p.work.connectTab(p.tab.id);
    expect(text(result)).toContain("not_found");
    expect(
      await p.j.database
        .selectFrom("agentOperations")
        .select(["state", "outcome", "handedOffAt"])
        .where("tool", "=", "browser_connect")
        .executeTakeFirstOrThrow(),
    ).toMatchObject({ state: "refused", outcome: "refused", handedOffAt: expect.any(Date) });
  } finally {
    p.work.changeTabs(undefined);
    await p.j.close();
  }
});

it("honours a Stop of the agent's task that arrives while the browser is parked, without a wake", async () => {
  const p = await parkedAfterWork("parked-stop");
  try {
    const operation = await p.j.database
      .selectFrom("agentOperations")
      .select("sessionId")
      .orderBy("createdAt", "desc")
      .executeTakeFirstOrThrow();
    await p.work.sessions.stopSession({
      ownerUserId: p.j.task.userId,
      sessionId: operation.sessionId,
      threadId: p.taskId,
    });
    const after = await p.work.use(p.read);
    expect(after.isError).toBe(true);
    expect(text(after)).toContain("stopped");
    expect(p.j.controller.effects).toEqual(parkedEffects);
    expect(await p.j.slot()).toMatchObject({ phase: "parked" });
  } finally {
    await p.j.close();
  }
});

it("restarts at once with an unredeemed connection ticket, which no longer attaches", async () => {
  const j = await journey("restart-ticket", { profile: true });
  let endpoint: Awaited<ReturnType<typeof standardCdpEndpoint>> | undefined;
  try {
    const home = await j.startHome();
    await home.service.start({ ownerId: j.task.userId, profileId: j.profile!.id });
    await j.draft();
    const work = await directWork(j, () => home);
    endpoint = await standardCdpEndpoint(() => home.service);
    const issued = await work.connect();
    expect(issued.isError, text(issued)).not.toBe(true);
    const { endpoint: url } = issued.structuredContent as { endpoint: string };
    // The ticket holds the gate until it is redeemed or ends: the restart revokes it first.
    expect(home.coordinator.gate.held).toBeGreaterThan(0);
    const asked = Date.now();
    await home.service.restartPooledBrowser(j.task.userId, j.task.runnerId, "with-ticket");
    expect(Date.now() - asked).toBeLessThan(15_000);
    expect(j.controller.effects).toEqual(["start", "stop", "start"]);
    await expect(endpoint.open(url)).rejects.toThrow();
  } finally {
    await endpoint?.close();
    await j.close();
  }
});

it("redeems no connection ticket and passes no frame while a restart holds admission", async () => {
  const j = await journey("ticket-held", { profile: true });
  let endpoint: Awaited<ReturnType<typeof standardCdpEndpoint>> | undefined;
  try {
    const home = await j.startHome();
    await home.service.start({ ownerId: j.task.userId, profileId: j.profile!.id });
    await j.draft();
    const work = await directWork(j, () => home);
    endpoint = await standardCdpEndpoint(() => home.service);
    const endpointOf = async () => {
      const issued = await work.connect();
      expect(issued.isError, text(issued)).not.toBe(true);
      return (issued.structuredContent as { endpoint: string }).endpoint;
    };
    // A refusal comes back as the command's CDP error, or as a closed connection.
    const refused = (sent: Promise<unknown>) =>
      sent.then(
        (reply) => (reply as { error?: { message?: string } }).error?.message ?? "answered",
        () => "closed",
      );
    // The restart's hold is set before its turn quiesces anything: the interval the loop has
    // not reached yet. A ticket redeemed then attaches nothing (the handshake may complete).
    const unredeemed = await endpointOf();
    home.coordinator.gate.set({ hold: "restart" });
    const late = await endpoint.open(unredeemed).catch(() => undefined);
    if (late)
      expect(await refused(late.send("Target.getTargets"))).toBe(
        "This browser is restarting. Request a new attachment.",
      );
    home.coordinator.gate.set({ hold: null });
    // A connection already attached passes no frame once the hold is set.
    const attached = await endpoint.open(await endpointOf());
    expect(await refused(attached.send("Target.getTargets"))).toBe("answered");
    home.coordinator.gate.set({ hold: "restart" });
    expect(await refused(attached.send("Target.getTargets"))).not.toBe("answered");
    expect(j.controller.effects).toEqual(["start"]);
  } finally {
    await endpoint?.close();
    await j.close();
  }
});

it("refuses an attach whose restart hold began after its last check, at the dispatch itself", async () => {
  const j = await journey("attach-dispatch-held", { profile: true });
  let endpoint: Awaited<ReturnType<typeof standardCdpEndpoint>> | undefined;
  const issue = BrowserAttachTicketSigner.prototype.issue;
  let holdAtIssue: (() => void) | undefined;
  const issuing = vi
    .spyOn(BrowserAttachTicketSigner.prototype, "issue")
    .mockImplementation(function (this: BrowserAttachTicketSigner, ...args) {
      const ticket = Reflect.apply(issue, this, args) as ReturnType<typeof issue>;
      // The attach's ticket is issued after every await and just before its dispatch.
      if ((args[0] as { standardCdp?: unknown }).standardCdp) holdAtIssue?.();
      return ticket;
    });
  try {
    const home = await j.startHome();
    await home.service.start({ ownerId: j.task.userId, profileId: j.profile!.id });
    await j.draft();
    const work = await directWork(j, () => home);
    endpoint = await standardCdpEndpoint(() => home.service);
    const issued = await work.connect();
    expect(issued.isError, text(issued)).not.toBe(true);
    const url = (issued.structuredContent as { endpoint: string }).endpoint;
    // What reaches the guest: an attach dispatched to its runtime.
    const reached = vi.spyOn(j.guest, "attachStandardCdp");
    holdAtIssue = () => {
      holdAtIssue = undefined;
      home.coordinator.gate.set({ hold: "restart" });
    };
    const refused = (sent: Promise<unknown>) =>
      sent.then(
        (reply) => (reply as { error?: { message?: string } }).error?.message ?? "answered",
        () => "closed",
      );
    const late = await endpoint.open(url).catch(() => undefined);
    const answer = late ? await refused(late.send("Target.getTargets")) : "closed";
    expect(holdAtIssue).toBeUndefined();
    expect(answer).not.toBe("answered");
    // Refused at the dispatch: nothing of it reached the guest.
    expect(reached).not.toHaveBeenCalled();
    expect(j.controller.effects).toEqual(["start"]);
  } finally {
    issuing.mockRestore();
    await endpoint?.close();
    await j.close();
  }
});

it("issues browser_connect for a parked browser after access checks and one wake, attaches for real, and refuses a frame for another document", async () => {
  const j = await journey("direct-connect", { profile: true });
  let endpoint: Awaited<ReturnType<typeof standardCdpEndpoint>> | undefined;
  try {
    const home = await j.startHome();
    await home.service.start({ ownerId: j.task.userId, profileId: j.profile!.id });
    await j.draft();
    const work = await directWork(j, () => home);
    endpoint = await standardCdpEndpoint(() => home.service);
    await vi.waitFor(() => expect(home.coordinator.gate.held).toBe(0));
    expect(await home.coordinator.tryPark()).toBe("parked");
    // Access is checked from Home data first: a profile outside the grant wakes nothing.
    const outside = await work.agent.client.callTool({
      name: "browser_connect",
      arguments: { profileId: "bpr_00000000-0000-4000-8000-000000000000", reason: "x" },
    });
    expect(outside.isError).toBe(true);
    expect(j.controller.effects).toEqual(["start", "pause"]);
    // One wake, then the ticket.
    const resume = holdResume(j.controller);
    const calling = work.connect();
    await before(resume.seen, calling, "The ticket");
    resume.allow();
    const issued = await calling;
    expect(issued.isError, text(issued)).not.toBe(true);
    const { endpoint: url } = issued.structuredContent as { endpoint: string };
    expect(j.controller.effects).toEqual(["start", "pause", "resume"]);
    // An outstanding ticket holds the gate: no park, so there is no wake after issue.
    expect(await home.coordinator.tryPark()).toBe("vetoed");
    const cdp = await endpoint.open(url);
    const targets = (await cdp.send("Target.getTargets")) as {
      result: { targetInfos: { targetId: string; type: string }[] };
    };
    const page = targets.result.targetInfos.find(({ type }) => type === "page");
    expect(page).toBeDefined();
    const attached = (await cdp.send("Target.attachToTarget", {
      targetId: page!.targetId,
      flatten: true,
    })) as { result: { sessionId: string } };
    const evaluated = (await cdp.send(
      "Runtime.evaluate",
      { expression: "1 + 1", returnByValue: true },
      attached.result.sessionId,
    )) as { result: { result: { value: number } } };
    expect(evaluated.result.result.value).toBe(2);
    expect(j.controller.effects).toEqual(["start", "pause", "resume"]);
    // The agent's page reloads into a new document: the next frame is refused and the socket
    // closes. (The runtime refuses a data: navigation, so a reload makes the new document.)
    for (const target of targets.result.targetInfos.filter(({ type }) => type === "page")) {
      const session = (await cdp.send("Target.attachToTarget", {
        targetId: target.targetId,
        flatten: true,
      })) as { result: { sessionId: string } };
      await cdp.send("Page.reload", {}, session.result.sessionId);
    }
    await vi.waitFor(async () => {
      await expect(
        cdp.send("Runtime.evaluate", { expression: "2" }, attached.result.sessionId),
      ).rejects.toThrow("closed");
    });
    // Every exit releases the hold: the browser can park again.
    await vi.waitFor(() => expect(home.coordinator.gate.held).toBe(0));
    expect(j.controller.effects).toEqual(["start", "pause", "resume"]);
  } finally {
    await endpoint?.close();
    await j.close();
  }
});

it("keeps a connected agent's paste, copy and cut off the browser's clipboard in its own page, through browser_use and browser_connect", async () => {
  const sentence =
    "The clipboard is not available to a connected agent. Use Input.insertText to enter text.";
  const permissionSentence = "Browser permissions cannot be changed by a connected agent.";
  const sentinel = `opensteer-clipboard-sentinel-${randomUUID()}`;
  /** What a script returned, encoded so that no transcript escaping can change it. */
  const outcomeOf = (result: Parameters<typeof text>[0]): unknown =>
    JSON.parse(decodeURIComponent(/outcome:([^:"\\]*):end/u.exec(text(result))![1]!));
  // A secure origin, so that the page's own clipboard API exists in the agent's page.
  const site = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end("<!doctype html><title>Form</title><input id=field>");
  });
  site.listen(0, "127.0.0.1");
  await once(site, "listening");
  const form = `http://127.0.0.1:${(site.address() as AddressInfo).port}/form`;
  const j = await journey("direct-clipboard", { profile: true });
  let endpoint: Awaited<ReturnType<typeof standardCdpEndpoint>> | undefined;
  try {
    const home = await j.startHome();
    const { session } = await home.service.start({
      ownerId: j.task.userId,
      profileId: j.profile!.id,
    });
    const [tab] = await home.service.savedPages(j.task.userId, session.id);
    if (!tab?.pageBinding) throw new Error("The saved profile has no durable tab.");
    // The agent's own page loads the form before the agent binds it: a pooled script is bound to
    // one document.
    const own = await j.launched()!.context.pages().at(-1)!.cdp();
    const previous = home.service.pageInventory(session.id)?.records.get(tab.id)?.documentId;
    await own.send("Page.navigate", { url: form });
    await vi.waitFor(async () => {
      expect(home.service.pageInventory(session.id)?.records.get(tab.id)?.documentId).not.toBe(
        previous,
      );
      const state = await own.send<{ result: { value: string } }>("Runtime.evaluate", {
        expression: "document.readyState",
        returnByValue: true,
      });
      expect(state.result.value).toBe("complete");
    });
    // A page in the same browser that the connection does not hold: the sentinel is copied there
    // with the browser's own copy command, outside any agent's CDP.
    const other = await j.launched()!.context.createPage();
    const person = await other.cdp();
    const key = (commands: string[], code: string) =>
      ["rawKeyDown", "keyUp"].map((type) =>
        person.send("Input.dispatchKeyEvent", {
          type,
          modifiers: 4,
          key: code.slice(3).toLowerCase(),
          code,
          ...(type === "keyUp" ? {} : { commands }),
        }),
      );
    const value = async (id: string) =>
      (
        await person.send<{ result: { value: string } }>("Runtime.evaluate", {
          expression: `document.getElementById(${JSON.stringify(id)}).value`,
          returnByValue: true,
        })
      ).result.value;
    const focus = (id: string) =>
      person.send("Runtime.evaluate", {
        expression: `(document.getElementById(${JSON.stringify(id)}).focus(), document.getElementById(${JSON.stringify(id)}).select())`,
      });
    await person.send("Runtime.evaluate", {
      expression: `document.body.innerHTML = '<input id="secret" value=${JSON.stringify(sentinel)}><input id="probe"><input id="after">'`,
    });
    await focus("secret");
    await Promise.all(key(["copy"], "KeyC"));
    /** What the browser's clipboard holds, read by pasting into a field of the person's page. */
    const clipboard = async (id: string) => {
      await focus(id);
      await Promise.all(key(["paste"], "KeyV"));
      return value(id);
    };
    expect(await clipboard("probe")).toBe(sentinel);

    const work = await directWork(j, () => home);
    const pasted = await work.use(`
      const page = await openPage(${JSON.stringify(tab.id)});
      await page.js("document.getElementById('field').focus(); location.origin");
      const refused = [];
      const attempt = async (name, run) => {
        try { await run(); refused.push([name, "performed"]); }
        catch (error) { refused.push([name, String(error && error.message)]); }
      };
      await attempt("Meta+V", () => page.keyboard.press("Meta+V"));
      await attempt("Control+V", () => page.keyboard.press("Control+V"));
      await attempt("Shift+Insert", () => page.keyboard.press("Shift+Insert"));
      await attempt("stated", () => page.pressKey("v", { modifiers: 4, commands: ["paste"] }));
      await attempt("pasteAndMatchStyle", () => page.pressKey("v", { modifiers: 12, commands: ["pasteAndMatchStyle"] }));
      for (const permission of ["clipboardReadWrite", "audioCapture", "videoCapture", "geolocation"])
        await attempt(permission, () => page.cdp("Browser.grantPermissions", { permissions: [permission] }));
      await attempt("setPermission", () => page.cdp("Browser.setPermission", { permission: { name: "camera" }, setting: "granted" }));
      await attempt("resetPermissions", () => page.cdp("Browser.resetPermissions", {}));
      const read = await page.cdp("Runtime.evaluate", {
        expression: "navigator.clipboard.readText().then(t => 'read:' + t, e => 'denied:' + e.name)",
        awaitPromise: true,
        userGesture: true,
        returnByValue: true,
      });
      const execPaste = await page.js("document.execCommand('paste')");
      return "outcome:" + encodeURIComponent(JSON.stringify({
        refused,
        read: read.result.value,
        execPaste,
        value: await page.js("document.getElementById('field').value"),
        html: await page.js("document.documentElement.outerHTML"),
      })) + ":end";
    `);
    expect(pasted.isError, text(pasted)).not.toBe(true);
    const outcome = outcomeOf(pasted) as {
      refused: [string, string][];
      read: string;
      execPaste: boolean;
      value: string;
      html: string;
    };
    const { html: _html, ...seen } = outcome;
    expect(outcome.refused, JSON.stringify(seen)).toEqual([
      ...["Meta+V", "Control+V", "Shift+Insert", "stated", "pasteAndMatchStyle"].map((name) => [
        name,
        expect.stringContaining(sentence),
      ]),
      ...[
        "clipboardReadWrite",
        "audioCapture",
        "videoCapture",
        "geolocation",
        "setPermission",
        "resetPermissions",
      ].map((name) => [name, expect.stringContaining(permissionSentence)]),
    ]);
    expect(outcome.read).toMatch(/^denied:/u);
    expect(outcome.execPaste).toBe(false);
    expect(outcome.value).toBe("");
    expect(text(pasted)).not.toContain(sentinel);

    // The reverse: the agent's copy and cut leave the clipboard holding what it held.
    const copied = await work.use(`
      const page = await openPage(${JSON.stringify(tab.id)});
      await page.js("const field = document.getElementById('field'); field.value = 'agent-text'; field.focus(); field.select(); true");
      const refused = [];
      for (const chord of ["Meta+C", "Meta+X", "Control+C", "Control+X", "Control+Insert", "Shift+Delete"]) {
        try { await page.keyboard.press(chord); refused.push(chord + ": performed"); }
        catch (error) { refused.push(chord + ": " + String(error && error.message)); }
      }
      return "outcome:" + encodeURIComponent(JSON.stringify({
        refused,
        value: await page.js("document.getElementById('field').value"),
      })) + ":end";
    `);
    expect(copied.isError, text(copied)).not.toBe(true);
    const copy = outcomeOf(copied) as { refused: string[]; value: string };
    expect(copy.refused).toEqual(
      ["Meta+C", "Meta+X", "Control+C", "Control+X", "Control+Insert", "Shift+Delete"].map(
        (chord) =>
          expect.stringMatching(new RegExp(`^${chord.replace("+", "\\+")}: .*${sentence}`, "u")),
      ),
    );
    // Cut left the agent's text where it was.
    expect(copy.value).toBe("agent-text");
    expect(await clipboard("after")).toBe(sentinel);

    // The same through a standard CDP connection, before anything reaches the page.
    endpoint = await standardCdpEndpoint(() => home.service);
    const issued = await work.connect();
    expect(issued.isError, text(issued)).not.toBe(true);
    const { endpoint: url } = issued.structuredContent as { endpoint: string };
    const cdp = await endpoint.open(url);
    const targets = (await cdp.send("Target.getTargets")) as {
      result: { targetInfos: { targetId: string; type: string }[] };
    };
    const page = targets.result.targetInfos.find(({ type }) => type === "page")!;
    const attached = (await cdp.send("Target.attachToTarget", {
      targetId: page.targetId,
      flatten: true,
    })) as { result: { sessionId: string } };
    const pageSession = attached.result.sessionId;
    await cdp.send(
      "Runtime.evaluate",
      {
        expression:
          "document.body.innerHTML = '<input id=field>'; document.getElementById('field').focus()",
      },
      pageSession,
    );
    const cmdV = {
      type: "rawKeyDown",
      modifiers: 4,
      key: "v",
      code: "KeyV",
      windowsVirtualKeyCode: 86,
    };
    for (const [method, params, scope] of [
      ["Input.dispatchKeyEvent", cmdV, pageSession],
      ["Input.dispatchKeyEvent", { ...cmdV, commands: ["paste"] }, pageSession],
      ["Input.dispatchKeyEvent", { ...cmdV, modifiers: 2 }, pageSession],
      [
        "Input.dispatchKeyEvent",
        { ...cmdV, key: "c", code: "KeyC", windowsVirtualKeyCode: 67 },
        pageSession,
      ],
    ] as const)
      expect(await cdp.send(method, params, scope), method).toMatchObject({
        error: { message: sentence },
      });
    // No permission changes at all, on the root or on its page.
    for (const scope of [undefined, pageSession])
      for (const [method, params] of [
        ["Browser.grantPermissions", { permissions: ["clipboardReadWrite"] }],
        ["Browser.grantPermissions", { permissions: ["audioCapture"] }],
        ["Browser.grantPermissions", { permissions: ["videoCapture"] }],
        ["Browser.grantPermissions", { permissions: ["geolocation"] }],
        ["Browser.setPermission", { permission: { name: "clipboard-read" }, setting: "granted" }],
        ["Browser.resetPermissions", {}],
      ] as const)
        expect(await cdp.send(method, params, scope), `${method} ${String(scope)}`).toMatchObject({
          error: { message: permissionSentence },
        });
    const field = (await cdp.send(
      "Runtime.evaluate",
      {
        expression: "[document.getElementById('field').value, document.documentElement.outerHTML]",
        returnByValue: true,
      },
      pageSession,
    )) as { result: { result: { value: [string, string] } } };
    expect(field.result.result.value[0]).toBe("");
    expect(field.result.result.value[1]).not.toContain(sentinel);
    expect(await clipboard("probe")).toBe(sentinel);
  } finally {
    await endpoint?.close();
    await j.close();
    site.close();
  }
});

it("keeps a person's own Run's paste chord as before, and refuses its clipboard grant, in real Chromium", async () => {
  const clipboardGrantSentence =
    "Clipboard permissions cannot be granted to a page. Paste with a key chord, or use Input.insertText to enter text.";
  const sentinel = `opensteer-clipboard-sentinel-${randomUUID()}`;
  // A secure origin, so that the page's own clipboard API exists.
  const site = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end("<!doctype html><title>Form</title><input id=field>");
  });
  site.listen(0, "127.0.0.1");
  await once(site, "listening");
  const form = `http://127.0.0.1:${(site.address() as AddressInfo).port}/form`;
  const j = await journey("own-clipboard");
  try {
    const home = await j.startHome();
    const { sessionId, tabId } = await home.service.openTab(
      j.task.userId,
      j.command("own-clipboard"),
    );
    const own = await j.launched()!.context.pages().at(-1)!.cdp();
    const previous = home.service.pageInventory(sessionId)?.records.get(tabId)?.documentId;
    await own.send("Page.navigate", { url: form });
    await vi.waitFor(async () => {
      expect(home.service.pageInventory(sessionId)?.records.get(tabId)?.documentId).not.toBe(
        previous,
      );
      const state = await own.send<{ result: { value: string } }>("Runtime.evaluate", {
        expression: "document.readyState",
        returnByValue: true,
      });
      expect(state.result.value).toBe("complete");
    });
    // The sentinel is copied in another page of the same browser, outside any agent's CDP.
    const other = await (await j.launched()!.context.createPage()).cdp();
    await other.send("Runtime.evaluate", {
      expression: `document.body.innerHTML = '<input id="secret" value=${JSON.stringify(sentinel)}>'; document.getElementById('secret').focus(); document.getElementById('secret').select()`,
    });
    for (const type of ["rawKeyDown", "keyUp"])
      await other.send("Input.dispatchKeyEvent", {
        type,
        modifiers: 4,
        key: "c",
        code: "KeyC",
        ...(type === "keyUp" ? {} : { commands: ["copy"] }),
      });

    const run = {
      agentBindingId: `run:${j.task.runId}`,
      ownerId: j.task.userId,
      environmentId: j.task.environmentId,
      threadId: j.task.threadId,
    };
    const scope = await j.store.runCapabilityScope(j.task.runId);
    if (!scope) throw new Error("The test Run has no browser authority.");
    const bound = await home.service.bindPage(
      {
        ...scope,
        aud: "opensteer-run-tools",
        iss: "opensteer-host",
        jti: randomUUID(),
        iat: 1,
        exp: 2,
      },
      (await j.tabs.get(j.task.userId, tabId))!,
    );
    const cdp = await home.service.attachCdpForAgent(
      { ...run, sessionId: bound.sessionId },
      () => {},
    );
    try {
      const { targetInfos } = (await cdp.request({ method: "Target.getTargets" })) as {
        targetInfos: { targetId: string; url: string }[];
      };
      const target = targetInfos.find(({ url }) => url === form)!;
      const { sessionId: page } = (await cdp.request({
        method: "Target.attachToTarget",
        parameters: { targetId: target.targetId, flatten: true },
      })) as { sessionId: string };
      const evaluate = async (expression: string, userGesture = false) =>
        (
          (await cdp.request({
            method: "Runtime.evaluate",
            parameters: { expression, awaitPromise: true, returnByValue: true, userGesture },
            sessionId: page,
          })) as { result: { value: unknown } }
        ).result.value;
      await evaluate("document.getElementById('field').focus()");
      // The person's own Run keeps what #638 gave it: paste by chord.
      for (const type of ["rawKeyDown", "keyUp"])
        await cdp.request({
          method: "Input.dispatchKeyEvent",
          parameters: {
            type,
            modifiers: 4,
            key: "v",
            code: "KeyV",
            ...(type === "keyUp" ? {} : { commands: ["paste"] }),
          },
          sessionId: page,
        });
      expect(await evaluate("document.getElementById('field').value")).toBe(sentinel);
      // A clipboard grant would outlast the Run and serve a connected agent's page script.
      for (const scope of [undefined, page])
        for (const parameters of [
          { permissions: ["clipboardReadWrite"] },
          { permissions: ["clipboardSanitizedWrite"] },
        ])
          await expect(
            cdp.request({
              method: "Browser.grantPermissions",
              parameters,
              ...(scope ? { sessionId: scope } : {}),
            }),
          ).rejects.toThrow(clipboardGrantSentence);
      expect(
        await evaluate(
          "navigator.clipboard.readText().then(t => 'read:' + t, e => 'denied:' + e.name)",
          true,
        ),
      ).toMatch(/^denied:/u);
    } finally {
      if (cdp.pooledClose) await cdp.pooledClose();
      else cdp.close();
    }
  } finally {
    await j.close();
    site.close();
  }
});

it("V2 (Opus M1): turning off the device Browser switch during browserSend.recheck refuses newPage without opening a page", async () => {
  let browserSwitchOn = true;
  let accessChecks = 0;
  const j = await journey("direct-v2-switch-off", {
    profile: true,
    chromium: false,
    requireAgentAccess: async () => {
      accessChecks += 1;
      if (!browserSwitchOn) {
        throw new OpensteerError({
          code: "forbidden",
          message: "Browser access is turned off on this device.",
        });
      }
    },
  });
  try {
    const home = await j.startHome();
    const { session } = await home.service.start({
      ownerId: j.task.userId,
      profileId: j.profile!.id,
    });
    const pagesBefore = home.service.pageInventory(session.id)?.records.size ?? 0;
    expect(pagesBefore).toBe(1);
    const work = await directWork(j, () => home);

    // Flip the device Browser switch OFF and run disableAgentAccess inside browserSend.recheck()'s
    // requireSelfDeviceId read — after #resumeTabOpen's #requireAgentAccess check already passed
    // and after send() released the Runner admission lane.
    const originalRequireDevice = j.store.requireSelfDeviceId.bind(j.store);
    let flipped = false;
    const deviceSpy = vi
      .spyOn(j.store, "requireSelfDeviceId")
      .mockImplementation(async (runnerId) => {
        const id = await originalRequireDevice(runnerId);
        // Once #resumeTabOpen's recheck has run its #requireAgentAccess check (accessChecks >= 2
        // during the openTab flow), simulate server.ts turning Browser off for this device.
        if (!flipped && accessChecks >= 2) {
          flipped = true;
          await home.service.withRunnerAdmission(j.task.runnerId, async () => {
            browserSwitchOn = false;
            await home.service.disableAgentAccess(j.task.runnerId);
          });
        }
        return id;
      });
    try {
      const result = await work.use(`await newPage("https://example.test/"); return "opened";`);
      expect(flipped).toBe(true);
      expect(result.isError).toBe(true);
      const pagesAfter = home.service.pageInventory(session.id)?.records.size ?? 0;
      expect(pagesAfter).toBe(pagesBefore);
    } finally {
      deviceSpy.mockRestore();
    }
  } finally {
    await j.close();
  }
});

it("lists, in its next call, a page a connected agent's script opened and left by throwing, and closes it", async () => {
  const site = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end("<!doctype html><title>Left open</title><p>left</p>");
  });
  site.listen(0, "127.0.0.1");
  await once(site, "listening");
  const origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  const j = await journey("direct-pages-left", { profile: true });
  try {
    const home = await j.startHome();
    await home.service.start({ ownerId: j.task.userId, profileId: j.profile!.id });
    const work = await directWork(j, () => home);
    // The script opens a page and throws before it closes it, as the real machine's did.
    const left = await work.use(
      `const page = await newPage(${JSON.stringify(`${origin}/left`)}); print(page.tabId); throw new Error("before its close");`,
    );
    expect(left.isError, text(left)).toBe(true);
    const tabId = /(?:tab|surface)_[A-Za-z0-9-]+/u.exec(text(left))?.[0];
    if (!tabId) throw new Error(`The script printed no tab: ${text(left)}`);
    // The next call of the same connection lists it ...
    const listed = await work.use("return (await pages()).map((page) => page.tabId);");
    expect(listed.isError, text(listed)).not.toBe(true);
    expect(text(listed)).toContain(tabId);
    // ... and closes it.
    const closed = await work.use(
      `const page = await openPage(${JSON.stringify(tabId)}); await page.close(); await sleep(500); return (await pages()).map((page) => page.tabId);`,
    );
    expect(closed.isError, text(closed)).not.toBe(true);
    expect(text(closed)).not.toContain(tabId);
    // A script that ends unknown (its other page closed under a command it had sent) leaves the
    // page it kept: the next call lists it too, and closes it.
    const lost = await work.use(
      `const kept = await newPage(${JSON.stringify(`${origin}/kept`)}); print(kept.tabId); const gone = await newPage(${JSON.stringify(`${origin}/gone`)}); await gone.close(); return await gone.title();`,
    );
    expect(lost.structuredContent, text(lost)).toMatchObject({ status: "unknown" });
    // An unknown result carries no output: the kept page is found by its address in the Home's rows.
    const keptId = await vi.waitFor(async () => {
      const kept = (await j.tabs.snapshot(j.task.userId)).rows.find(
        (row) => row.kind === "page" && row.url?.includes("/kept"),
      );
      if (!kept) throw new Error("The kept page has no tab row.");
      return kept.id;
    });
    const relisted = await work.use("return (await pages()).map((page) => page.tabId);");
    expect(relisted.isError, text(relisted)).not.toBe(true);
    expect(text(relisted)).toContain(keptId);
    const reclosed = await work.use(
      `const page = await openPage(${JSON.stringify(keptId)}); await page.close(); await sleep(500); return (await pages()).map((page) => page.tabId);`,
    );
    expect(reclosed.isError, text(reclosed)).not.toBe(true);
    expect(text(reclosed)).not.toContain(keptId);
  } finally {
    await j.close();
    site.close();
  }
});

it("lets a connected agent reach the page-handle limit with pages its scripts left, then list and close them all and go on", async () => {
  const j = await journey("direct-pages-limit", { profile: true });
  try {
    const home = await j.startHome();
    await home.service.start({ ownerId: j.task.userId, profileId: j.profile!.id });
    const work = await directWork(j, () => home);
    const left: string[] = [];
    // Each call leaves its real Chromium pages open when it throws. Blank pages and batches
    // exercise accumulation across failed calls without navigating or serially opening 16 pages.
    for (let batch = 0; batch < 4; batch++) {
      const result = await work.use(`
        const opened = await Promise.all(Array.from({ length: 4 }, () => newPage("about:blank")));
        for (const page of opened) print(page.tabId);
        throw new Error("before its close");
      `);
      expect(result.isError, text(result)).toBe(true);
      expect(text(result)).toContain("before its close");
      const tabIds = text(result).match(/(?:tab|surface)_[A-Za-z0-9-]+/gu) ?? [];
      expect(tabIds, text(result)).toHaveLength(4);
      left.push(...tabIds);
    }
    expect(new Set(left).size).toBe(16);

    const refused = await work.use('return (await newPage("about:blank")).tabId;');
    expect(refused.isError, text(refused)).toBe(true);
    expect(text(refused)).toContain(
      "At most 16 page handles may be open in a browser context, and pages your earlier scripts opened stay open until they are closed.",
    );
    expect(text(refused)).toContain(
      "List them with pages(), and close each one you no longer need with (await openPage(tabId)).close().",
    );

    const cleared = await work.use(`
      const left = new Set(${JSON.stringify(left)});
      const listed = (await pages()).filter(({ tabId }) => left.has(tabId));
      if (listed.length !== left.size) throw new Error("Some of the pages left open were missing from pages().");
      await Promise.all(listed.map(async ({ tabId }) => {
        const page = await openPage(tabId);
        await page.close();
      }));
      return (await pages()).map(({ tabId }) => tabId);
    `);
    expect(cleared.isError, text(cleared)).not.toBe(true);
    for (const tabId of left) expect(text(cleared)).not.toContain(tabId);

    // Closed pages count no more: the agent opens a new one.
    const next = await work.use(
      'const page = await newPage("about:blank"); const id = page.tabId; await page.close(); return id;',
    );
    expect(next.isError, text(next)).not.toBe(true);
  } finally {
    await j.close();
  }
  // Seventeen real Chromium pages opened and sixteen closed: nine seconds alone on a fast Mac, and
  // past the 30-second default on a shared CI runner running three other files.
}, 90_000);

it("ends the page of every tab the person closes while a connected agent's handle holds it: the handle ends in plain words and the agent opens a new page", async () => {
  const site = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end("<!doctype html><title>Held</title><p>held</p>");
  });
  site.listen(0, "127.0.0.1");
  await once(site, "listening");
  const origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  const j = await journey("direct-pages-person-close", { profile: true });
  try {
    const home = await j.startHome();
    const { session } = await home.service.start({
      ownerId: j.task.userId,
      profileId: j.profile!.id,
    });
    const [own] = await home.service.savedPages(j.task.userId, session.id);
    if (!own?.pageBinding) throw new Error("The saved profile has no durable tab.");
    const work = await directWork(j, () => home);
    // The agent opens a page of its own and binds the person's tab, and keeps both handles.
    const held = await work.use(
      `globalThis.mine = await newPage(${JSON.stringify(`${origin}/held`)}); globalThis.theirs = await openPage(${JSON.stringify(own.id)}); return mine.tabId;`,
    );
    expect(held.isError, text(held)).not.toBe(true);
    const mineId = /(?:tab|surface)_[A-Za-z0-9-]+/u.exec(text(held))?.[0];
    if (!mineId) throw new Error(`The script returned no tab: ${text(held)}`);
    // The person closes both, by the route the web app's close-all calls (tabs.close).
    const tabs = new TabService({
      store: j.tabs,
      pages: home.service.pageTabs,
      nativeTargets: { onTargetAcquired: () => () => undefined },
      authorizeMembership: async () => undefined,
      onError: (error: unknown) => {
        throw error;
      },
    } as never);
    const result = await tabs.close(
      { kind: "person", ownerId: j.task.userId },
      [mineId as TabRecord["id"], own.id],
      "person-close-all",
    );
    expect(result.failed).toEqual([]);
    expect([...result.closed].sort()).toEqual([mineId, own.id].sort());
    // Each page closes, the agent's and the person's own alike: closing a tab ends its page,
    // whoever opened it and whatever holds it.
    await vi.waitFor(
      () => {
        expect(home.service.tabStateOf(session.id, mineId as never)).toBeUndefined();
        expect(home.service.tabStateOf(session.id, own.id)).toBeUndefined();
      },
      { timeout: 10_000 },
    );
    // The agent's handles end as a closed page's do: an ordinary error its script catches, in
    // plain words, the next use and every one after it; and the agent goes on in a new page.
    const after = await work.use(
      `const out = []; for (const page of [mine, theirs]) for (let use = 0; use < 2; use++) { try { await page.title(); out.push("ran"); } catch (error) { out.push(error.code + ": " + error.message); } } const fresh = await newPage(${JSON.stringify(`${origin}/again`)}); out.push("fresh:" + await fresh.title()); out.push("listed:" + JSON.stringify((await pages()).map((page) => page.tabId))); return out;`,
    );
    expect(after.isError, text(after)).not.toBe(true);
    const lines = JSON.parse(
      (after.content as { type: string; text: string }[]).find(({ type }) => type === "text")!.text,
    ) as string[];
    expect(lines, text(after)).toHaveLength(6);
    for (const first of [lines[0], lines[2]])
      expect(first).toMatch(
        /^conflict: (?:page\.\w+\(\): )?The browser page attachment has ended\.$/u,
      );
    // A later use reads as a narrowed-away handle's later use does: nothing of it is left.
    for (const later of [lines[1], lines[3]])
      expect(later).toMatch(
        /This page handle has ended\. Bind the tab again with openPage\(tabId\)\./u,
      );
    expect(lines[4]).toBe("fresh:Held");
    expect(lines[5]).not.toContain(mineId);
    expect(lines[5]).not.toContain(own.id);
  } finally {
    await j.close();
    site.close();
  }
});

it("tells the agent and the person that the person closed the tab a call was using: its outcome unknown, its cause said", async () => {
  const hits: string[] = [];
  const site = createServer((request, response) => {
    hits.push(request.url ?? "/");
    response.writeHead(200, { "content-type": "text/html" });
    response.end("<!doctype html><title>Held</title><p>held</p>");
  });
  site.listen(0, "127.0.0.1");
  await once(site, "listening");
  const origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  const j = await journey("direct-person-close-mid-call", { profile: true });
  try {
    const home = await j.startHome();
    await home.service.start({ ownerId: j.task.userId, profileId: j.profile!.id });
    const work = await directWork(j, () => home);
    const held = await work.use(
      `globalThis.mine = await newPage(${JSON.stringify(`${origin}/held`)}); return mine.tabId;`,
    );
    expect(held.isError, text(held)).not.toBe(true);
    const mineId = /(?:tab|surface)_[A-Za-z0-9-]+/u.exec(text(held))?.[0];
    if (!mineId) throw new Error(`The script returned no tab: ${text(held)}`);
    // The agent's script uses the page, waits, and uses it again: the person closes the tab
    // between the two, as the tester did.
    const running = work.use(
      `const marker = (await mine.title()) + "-private-timeout-marker";
       print(marker);
       await mine.goto(${JSON.stringify(`${origin}/started`)});
       await mine.waitForTimeout(4000);
       try { await mine.title(); } catch {}
       throw new Error(marker);`,
    );
    await vi.waitFor(() => expect(hits).toContain("/started"), { timeout: 15_000 });
    const tabs = new TabService({
      store: j.tabs,
      pages: home.service.pageTabs,
      nativeTargets: { onTargetAcquired: () => () => undefined },
      authorizeMembership: async () => undefined,
      onError: (error: unknown) => {
        throw error;
      },
    } as never);
    const closed = await tabs.close(
      { kind: "person", ownerId: j.task.userId },
      [mineId as TabRecord["id"]],
      "person-close-mid-call",
    );
    expect(closed.failed).toEqual([]);
    // Rule 4: a command was in flight, so its effect is unknown; the Home knows why, and says so.
    const result = await running;
    expect(result.structuredContent, text(result)).toMatchObject({
      status: "unknown",
      next: "The person closed this tab while the command ran; whether it took effect is unknown. Open the page again if you still need it.",
    });
    expect(text(result)).not.toContain("lost track");
    expect(JSON.stringify(result)).not.toContain("Held-private-timeout-marker");
    const operation = await j.database
      .selectFrom("agentOperations")
      .select(["id", "state", "outcome", "ending", "resultSummary"])
      .orderBy("createdAt", "desc")
      .executeTakeFirstOrThrow();
    expect(operation).toMatchObject({
      state: "unknown",
      outcome: "unknown",
      ending: "tab-closed",
      resultSummary: null,
    });
    // The person's activity reads the same cause.
    const [listed] = (
      await listAgentOperations(j.database, {
        userId: j.task.userId,
        connectionId: work.agent.id,
        limit: 1,
      })
    ).operations;
    expect(operationRow(listed!).detail).toBe(
      "You closed this tab while it ran, so Opensteer can’t say whether this happened. Check before trying again.",
    );
  } finally {
    await j.close();
    site.close();
  }
});

/** The person's own close and reopen, by the routes the web app calls. */

it("never says the person closed a tab while a command ran when they closed it before the call began", async () => {
  const site = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end("<!doctype html><title>Page</title><p>page</p>");
  });
  site.listen(0, "127.0.0.1");
  await once(site, "listening");
  const origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  const j = await journey("direct-person-closed-before", { profile: true });
  try {
    const home = await j.startHome();
    await home.service.start({ ownerId: j.task.userId, profileId: j.profile!.id });
    const work = await directWork(j, () => home);
    const opened = await work.use(
      `globalThis.closed = await newPage(${JSON.stringify(`${origin}/closed`)}); globalThis.other = await newPage(${JSON.stringify(`${origin}/other`)}); return closed.tabId;`,
    );
    const closedId = /(?:tab|surface)_[A-Za-z0-9-]+/u.exec(text(opened))?.[0];
    if (!closedId) throw new Error(`The script returned no tab: ${text(opened)}`);
    // The person closes the tab and its page ends; only afterwards does the next call begin.
    const row = await j.tabs.get(j.task.userId, closedId as TabRecord["id"]);
    if (!row?.pageBinding) throw new Error("The closed tab had no page.");
    await personTabs(j, home).close(
      { kind: "person", ownerId: j.task.userId },
      [closedId as TabRecord["id"]],
      "person-close-before",
    );
    await vi.waitFor(
      () =>
        expect(
          home.service.tabStateOf(row.pageBinding!.sessionId, row.pageBinding!.surfaceId),
        ).toBeUndefined(),
      { timeout: 10_000 },
    );
    // It sends on another page, then touches its stale handle to the closed one.
    const later = await work.use(`await other.title(); return await closed.title();`);
    expect(text(later)).not.toContain(tabClosedSentence);
    const operation = await j.database
      .selectFrom("agentOperations")
      .select(["ending"])
      .orderBy("createdAt", "desc")
      .executeTakeFirstOrThrow();
    expect(operation.ending).not.toBe("tab-closed");
  } finally {
    await j.close();
    site.close();
  }
});

it("never says the person closed a tab they closed and reopened before the call, when contact is later lost under a command on it", async () => {
  const hits: string[] = [];
  const site = createServer((request, response) => {
    hits.push(request.url ?? "/");
    response.writeHead(200, { "content-type": "text/html" });
    response.end("<!doctype html><title>Page</title><p>page</p>");
  });
  site.listen(0, "127.0.0.1");
  await once(site, "listening");
  const origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  const j = await journey("direct-person-reopened", { profile: true, channelDeadlineMs: 20_000 });
  try {
    const home = await j.startHome();
    await home.service.start({ ownerId: j.task.userId, profileId: j.profile!.id });
    const work = await directWork(j, () => home);
    const opened = await work.use(
      `globalThis.keeps = await newPage(${JSON.stringify(`${origin}/keeps`)}); const page = await newPage(${JSON.stringify(`${origin}/reopened`)}); return page.tabId;`,
    );
    const tabId = /(?:tab|surface)_[A-Za-z0-9-]+/u.exec(text(opened))?.[0] as TabRecord["id"];
    if (!tabId) throw new Error(`The script returned no tab: ${text(opened)}`);
    // Another page keeps the browser session open, so the reopened tab's page joins the same one.
    // The person closes the tab and reopens it (a page of its own).
    await personTabs(j, home).close(
      { kind: "person", ownerId: j.task.userId },
      [tabId],
      "person-close-then-reopen",
    );
    await j.tabs.reopen(j.task.userId, tabId, "person-reopen");
    // The reopened tab loads its address in a page of its own when it is first opened.
    await vi.waitFor(
      async () => {
        const ready = await work.use(
          `const page = await openPage(${JSON.stringify(tabId)}); return await page.title();`,
        );
        expect(text(ready)).toContain("Page");
      },
      { timeout: 15_000 },
    );
    // A later call uses the reopened tab, and contact is lost under its command: nothing the
    // person did ended it. The cut waits for the page itself to show the command ran: cut on
    // the navigation's hit alone, it could land after the command existed but before it was
    // sent, whose honest answer is failed with nothing sent (workbench-1, 1 run in 3).
    const hanging = work.use(
      `const page = await openPage(${JSON.stringify(tabId)}); await page.goto(${JSON.stringify(`${origin}/hang`)}); return await page.js("(fetch('/sent'), new Promise(() => {}))");`,
    );
    await Promise.race([
      vi.waitFor(() => expect(hits).toContain("/sent"), { timeout: 15_000 }),
      hanging.then((result) => {
        throw new Error(`The call ended before its command hung: ${text(result)}`);
      }),
    ]);
    j.runnerDown();
    const later = await hanging;
    expect(later.structuredContent, text(later)).toMatchObject({ status: "unknown" });
    expect(text(later)).not.toContain(tabClosedSentence);
    const operation = await j.database
      .selectFrom("agentOperations")
      .select(["ending"])
      .orderBy("createdAt", "desc")
      .executeTakeFirstOrThrow();
    expect(operation.ending).not.toBe("tab-closed");
  } finally {
    await j.close();
    site.close();
  }
});

/** The direct-work task the connection's live agent session runs now. */

it("lists, opens and closes, in a later direct-work task of the same connection, a tab its earlier task left before its session ended idle", async () => {
  const site = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end("<!doctype html><title>Kept</title><p>kept</p>");
  });
  site.listen(0, "127.0.0.1");
  await once(site, "listening");
  const origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  const j = await journey("direct-pages-across-tasks", { profile: true });
  try {
    const home = await j.startHome();
    await home.service.start({ ownerId: j.task.userId, profileId: j.profile!.id });
    const work = await directWork(j, () => home, { realAuthority: true });
    // The earlier task opens a page and keeps it open.
    const kept = await work.use(
      `globalThis.kept = await newPage(${JSON.stringify(`${origin}/kept`)}); return kept.tabId;`,
    );
    expect(kept.isError, text(kept)).not.toBe(true);
    const tabId = /(?:tab|surface)_[A-Za-z0-9-]+/u.exec(text(kept))?.[0];
    if (!tabId) throw new Error(`The script returned no tab: ${text(kept)}`);
    const earlier = await liveTask(j);
    // The agent goes quiet: its agent session ends idle; its next call runs in a new task.
    await work.sessions.endIdle(Date.now() + 60 * 60_000);
    const listed = await work.use("return (await pages()).map((page) => page.tabId);");
    expect(listed.isError, text(listed)).not.toBe(true);
    expect(await liveTask(j)).not.toBe(earlier);
    expect(text(listed)).toContain(tabId);
    const closed = await work.use(
      `const page = await openPage(${JSON.stringify(tabId)}); print(await page.title()); await page.close(); await sleep(500); return (await pages()).map((page) => page.tabId);`,
    );
    expect(closed.isError, text(closed)).not.toBe(true);
    expect(text(closed)).toContain("Kept");
    expect(text(closed)).not.toContain(tabId);
  } finally {
    await j.close();
    site.close();
  }
});

it("still reads a connection's tabs as non-existent to another connection, after its session ends", async () => {
  const site = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end("<!doctype html><title>Mine</title><p>mine</p>");
  });
  site.listen(0, "127.0.0.1");
  await once(site, "listening");
  const origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  const j = await journey("direct-pages-other-connection", { profile: true });
  try {
    const home = await j.startHome();
    await home.service.start({ ownerId: j.task.userId, profileId: j.profile!.id });
    const work = await directWork(j, () => home, { realAuthority: true });
    const mine = await work.use(
      `globalThis.mine = await newPage(${JSON.stringify(`${origin}/mine`)}); return mine.tabId;`,
    );
    const tabId = /(?:tab|surface)_[A-Za-z0-9-]+/u.exec(text(mine))?.[0];
    if (!tabId) throw new Error(`The script returned no tab: ${text(mine)}`);
    // This connection's session ends idle: its tabs become no one else's. Another connection, its
    // grant selected on the same profile, still reads them as tabs that do not exist.
    await work.sessions.endIdle(Date.now() + 60 * 60_000);
    const other = await work.anotherAgent();
    const listed = await other("return (await pages()).map((page) => page.tabId);");
    expect(listed.isError, text(listed)).not.toBe(true);
    expect(text(listed)).not.toContain(tabId);
    const bound = await other(
      `try { await openPage(${JSON.stringify(tabId)}); return "bound"; } catch (error) { return error.message; }`,
    );
    expect(text(bound)).not.toContain('"bound"');
    expect(text(bound)).toContain("Tab not found.");
  } finally {
    await j.close();
    site.close();
  }
});

it("closes the tab with its page when the agent's own script closes it and the browser confirms", async () => {
  const site = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end("<!doctype html><title>Done</title><p>done</p>");
  });
  site.listen(0, "127.0.0.1");
  await once(site, "listening");
  const origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  const j = await journey("direct-page-close-row", { profile: true });
  try {
    const home = await j.startHome();
    const { session } = await home.service.start({
      ownerId: j.task.userId,
      profileId: j.profile!.id,
    });
    const [own] = await home.service.savedPages(j.task.userId, session.id);
    if (!own?.pageBinding) throw new Error("The saved profile has no durable tab.");
    // Under the real tab authority, with a grant that reaches the person's tabs.
    const work = await directWork(j, () => home, {
      realAuthority: true,
      grant: { scope: "everything" },
    });
    // The agent's own page, and the person's tab the agent bound: each closed by the script.
    const done = await work.use(
      `const page = await newPage(${JSON.stringify(`${origin}/done`)}); const id = page.tabId; await page.close(); const theirs = await openPage(${JSON.stringify(own.id)}); await theirs.close(); return id;`,
    );
    expect(done.isError, text(done)).not.toBe(true);
    const tabId = /(?:tab|surface)_[A-Za-z0-9-]+/u.exec(text(done))?.[0];
    if (!tabId) throw new Error(`The script returned no tab: ${text(done)}`);
    // Closed in the same command: no tab the person sees is left with no page behind it.
    for (const closed of [tabId, own.id])
      expect(
        (await j.tabs.get(j.task.userId, closed as TabRecord["id"], true))?.closedAt,
        closed,
      ).not.toBeNull();
  } finally {
    await j.close();
    site.close();
  }
});

it("releases the badge and Watch when a script closes its page", async () => {
  const { site, origin } = await pagesSite();
  let forget: ((ownerId: Journey["task"]["userId"], tabIds: readonly string[]) => void) | undefined;
  const j = await journey("direct-page-close-hold", {
    profile: true,
    onHoldsDropped: (ownerId, tabIds) => forget?.(ownerId, tabIds),
  });
  try {
    const home = await j.startHome();
    const work = await directWork(j, () => home, { realAuthority: true });
    forget = (ownerId, tabIds) => {
      for (const tabId of tabIds) work.sessions.liveWork.forgetTab(ownerId, tabId);
    };
    const tab = tabOf(
      await work.use(
        `globalThis.pageToClose = await newPage("${origin}/held"); return pageToClose.tabId;`,
      ),
    );
    const saved = await row(j, tab);
    const { threadId, id: sessionId } = await sessionOf(j);
    const readHold = async () =>
      (await home.service.pageTabs.state!(j.task.userId, saved, j.database)).usedBy;
    expect(await readHold()).toEqual([{ taskId: threadId, since: expect.any(String) }]);
    expect(work.sessions.liveWork.places(j.task.userId)).toEqual([
      { threadId, sessionId, tabId: tab },
    ]);

    const closed = await work.use("await pageToClose.close();");
    expect(closed.isError, text(closed)).not.toBe(true);
    await home.service.flushPendingTabDescriptors();
    expect((await j.tabs.get(j.task.userId, saved.id, true))?.closedAt).toBeInstanceOf(Date);
    expect.soft(await readHold()).toEqual([]);
    expect(work.sessions.liveWork.places(j.task.userId)).toEqual([]);
  } finally {
    await j.close();
    site.close();
  }
});
