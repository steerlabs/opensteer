import { expect, it } from "vitest";
// @ts-expect-error The standalone Harness runs directly as JavaScript.
import { CdpProtocolError, createPage } from "./page.mjs";

function ownerConflict(shape: "reason" | "code" = "reason"): Error {
  const message = "Another producer holds input on this page.";
  if (shape === "code")
    return Object.assign(new Error(message), { code: "browser-input-owner-conflict" });
  return Object.assign(new CdpProtocolError(message), {
    code: -32_000,
    reason: "browser-input-owner-conflict",
  });
}

function createFormFixture(options: {
  readonly conflictOn: "insertText" | "mousePressed";
  readonly conflictCount?: number;
  readonly conflictAt?: number;
  readonly shape?: "reason" | "code";
}) {
  let insertCalls = 0;
  let pressCalls = 0;
  const mouseEvents: string[] = [];
  const command = async (method: string, params: Record<string, unknown> = {}) => {
    if (method === "Runtime.evaluate") return { result: { objectId: "document" } };
    if (method === "Runtime.getProperties")
      return { result: [{ name: "0", value: { objectId: "element" } }] };
    if (method === "Browser.getVersion")
      return { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X)" };
    if (method === "Runtime.releaseObjectGroup") return {};
    if (method === "Runtime.callFunctionOn") {
      const action = (params.arguments as Array<{ value?: string }> | undefined)?.[0]?.value;
      if (action === "resolve") return { result: { objectId: "matches" } };
      if (action === "geometry")
        return {
          result: {
            value: {
              point: { x: 20, y: 20 },
              box: { x: 10, y: 10, width: 100, height: 24 },
              visibilityState: "visible",
            },
          },
        };
      if (action === "focused") return { result: { value: true } };
      return { result: { value: {} } };
    }
    if (method === "Input.insertText") {
      insertCalls += 1;
      if (
        options.conflictOn === "insertText" &&
        (options.conflictAt !== undefined
          ? insertCalls === options.conflictAt
          : insertCalls <= (options.conflictCount ?? 0))
      )
        throw ownerConflict(options.shape);
      return {};
    }
    if (method === "Input.dispatchMouseEvent") {
      const type = String(params.type ?? "");
      mouseEvents.push(type);
      if (options.conflictOn === "mousePressed" && type === "mousePressed") {
        pressCalls += 1;
        if (
          options.conflictAt !== undefined
            ? pressCalls === options.conflictAt
            : pressCalls <= (options.conflictCount ?? 0)
        )
          throw ownerConflict(options.shape);
      }
      return {};
    }
    throw new Error(`Unexpected CDP command: ${method}`);
  };
  const { page } = createPage({
    bind: async () => ({ sessionId: "session" }),
    enableInput: async () => ({}),
    watchDialog: () => ({ promise: new Promise(() => {}), cancel: () => {} }),
    command,
  });
  return {
    page,
    mouseEvents,
    get insertCalls() {
      return insertCalls;
    },
  };
}

it("retries fill() when another producer temporarily holds a key on the page", async () => {
  const fixture = createFormFixture({ conflictOn: "insertText", conflictCount: 1 });
  await expect(fixture.page.locator("#city").fill("Boston")).resolves.toBeUndefined();
  expect(fixture.insertCalls).toBe(2);
});

it("retries fill() when the owner conflict arrives through browser_use error.code", async () => {
  const fixture = createFormFixture({ conflictOn: "insertText", conflictCount: 1, shape: "code" });
  await expect(fixture.page.locator("#city").fill("Boston")).resolves.toBeUndefined();
  expect(fixture.insertCalls).toBe(2);
});

it("retries click() after an unsent mousePressed conflict without sending a spurious mouseReleased", async () => {
  const fixture = createFormFixture({ conflictOn: "mousePressed", conflictCount: 1 });
  await expect(fixture.page.locator("#submit").click()).resolves.toBeUndefined();
  expect(fixture.mouseEvents.filter((type) => type === "mousePressed")).toHaveLength(2);
  expect(fixture.mouseEvents.filter((type) => type === "mouseReleased")).toHaveLength(1);
});

it("does not replay dblclick() when the second press conflicts after the first click was dispatched", async () => {
  const fixture = createFormFixture({ conflictOn: "mousePressed", conflictAt: 2 });
  const error = await fixture.page
    .locator("#submit")
    .dblclick()
    .then(
      () => null,
      (caught: unknown) => caught as Error,
    );
  expect(error).toBeInstanceOf(Error);
  expect(error!.message).toMatch(/Another producer holds input on this page\./u);
  expect(error!.message).toMatch(/outcome unknown after input was dispatched/u);
  expect(fixture.mouseEvents.filter((type) => type === "mousePressed")).toHaveLength(2);
  expect(fixture.mouseEvents.filter((type) => type === "mouseReleased")).toHaveLength(1);
});

it("reports a clean timeout without claiming outcome unknown when the conflict outlasts timeout", async () => {
  const fixture = createFormFixture({
    conflictOn: "insertText",
    conflictCount: Number.POSITIVE_INFINITY,
  });
  const error = await fixture.page
    .locator("#city")
    .fill("Boston", { timeout: 250 })
    .then(
      () => null,
      (caught: unknown) => caught as Error,
    );
  expect(error).toBeInstanceOf(Error);
  expect(error!.message).toMatch(/Timeout 250ms: Another producer holds input on this page\./u);
  expect(error!.message).not.toMatch(/outcome unknown/iu);
});
