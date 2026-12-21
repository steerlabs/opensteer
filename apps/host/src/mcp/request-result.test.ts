import { createId, OpensteerError, type Request } from "@opensteer/core";
import { expect, it } from "vitest";
import {
  card_request,
  chrome_cookies_request,
  saved_login_request,
} from "@opensteer/agent-tools/tools";
import {
  savedLoginAgentResult,
  cardAgentResult,
  chromeCookiesAgentResult,
} from "../browser/agent-request-results.js";
import {
  requestResult,
  reachableRequestPage,
  questionResult,
  taskChangeReceipt,
} from "./request-result.js";

it("preserves persisted request identity and status independently of credential availability", () => {
  for (const status of ["pending", "fulfilled", "declined", "withdrawn", "cancelled"] as const) {
    const request = {
      id: createId("request"),
      kind: "browser.password-sign-in",
      status,
    } as Request;
    expect(
      savedLoginAgentResult(
        { status: "unavailable", site: "https://example.com", reason: "expired" },
        request,
      ),
    ).toMatchObject({
      requestId: request.id,
      kind: request.kind,
      status,
      loginStatus: "unavailable",
      reason: "expired",
    });
    expect(requestResult({ ...request, kind: "person.question" }, "Continue").kind).toBe(
      "person.question",
    );
  }
});
it("reports direct cookie delivery without inventing a Request", () => {
  expect(
    chromeCookiesAgentResult(
      { status: "copied", site: "https://example.com", sourceName: "Chrome", profileName: null },
      null,
    ),
  ).toMatchObject({
    requestId: null,
    kind: "browser.sign-in",
    status: "fulfilled",
    cookiesStatus: "copied",
    next: expect.stringMatching(/reload/iu),
  });
});

const site = "https://example.com";
const unavailable = { status: "unavailable", site, reason: "unsupported" } as const;

it.each([
  ["login", saved_login_request, savedLoginAgentResult, "loginStatus"],
  ["card", card_request, cardAgentResult, "cardStatus"],
  ["cookies", chrome_cookies_request, chromeCookiesAgentResult, "cookiesStatus"],
] as const)(
  "reports %s unavailable without inventing fulfillment",
  (_name, tool, result, field) => {
    const output = result(unavailable, null);
    expect(output).toMatchObject({
      requestId: null,
      status: "blocked",
      [field]: "unavailable",
      reason: "unsupported",
    });
    expect(tool.output.safeParse(output).success).toBe(true);
    expect(tool.output.safeParse({ ...output, status: "fulfilled" }).success).toBe(false);
  },
);

it("distinguishes a ready card from delegated approval and a remembered decline", () => {
  const ready = cardAgentResult(
    { status: "ready", site, cardRef: `crd_${"a".repeat(32)}`, brand: "Visa", lastFour: "4242" },
    null,
  );
  expect(ready).toMatchObject({ requestId: null, status: "fulfilled", cardStatus: "ready" });
  expect(card_request.output.safeParse(ready).success).toBe(true);
  for (const status of ["needs-approval", "declined"] as const) {
    const blocked = cardAgentResult({ status, site }, null);
    expect(blocked).toMatchObject({ requestId: null, status: "blocked", cardStatus: status });
    expect(card_request.output.safeParse(blocked).success).toBe(true);
    expect(card_request.output.safeParse({ ...ready, cardStatus: status }).success).toBe(false);
  }
  expect(
    card_request.output.safeParse({
      ...ready,
      requestId: createId("request"),
      status: "pending",
      cardStatus: "pending",
    }).success,
  ).toBe(false);
});

it("preserves credential pending when approval settles before the handler reads its Request", () => {
  const request = {
    id: createId("request"),
    kind: "browser.password-sign-in",
    status: "fulfilled",
  } as Request;
  const result = { status: "pending", requestId: request.id, site, replayed: false } as const;
  for (const [tool, output, field] of [
    [saved_login_request, savedLoginAgentResult(result, request), "loginStatus"],
    [card_request, cardAgentResult(result, request), "cardStatus"],
    [
      chrome_cookies_request,
      chromeCookiesAgentResult(result, { ...request, kind: "browser.sign-in" }),
      "cookiesStatus",
    ],
  ] as const) {
    expect(output).toMatchObject({
      requestId: request.id,
      status: "fulfilled",
      [field]: "pending",
    });
    expect(tool.output.safeParse(output).success).toBe(true);
  }
});

it("fills pages from reachable Requests without counting hidden proposals or returning an empty next page", async () => {
  const rows = Array.from({ length: 7 }, () => ({ id: createId("request") }) as Request);
  const read = async (before: string | undefined, limit: number) => {
    const start = Number(before ?? 0);
    const end = start + limit;
    return {
      requests: rows.slice(start, end),
      window: { totalItems: rows.length, nextBefore: end < rows.length ? String(end) : null },
    };
  };
  const visible = async (request: Request) => [1, 3, 5].includes(rows.indexOf(request));
  const first = await reachableRequestPage(read, visible, undefined, 2);
  expect(first).toEqual({ requests: [rows[1], rows[3]], nextBefore: "4" });
  expect(await reachableRequestPage(read, visible, first.nextBefore!, 2)).toEqual({
    requests: [rows[5]],
    nextBefore: null,
  });
  expect(await reachableRequestPage(read, visible, undefined, 3)).toEqual({
    requests: [rows[1], rows[3], rows[5]],
    nextBefore: null,
    totalItems: 3,
  });
});

it("reports a dismissal without inventing an answer or repeating personal text in guidance", () => {
  const request = {
    id: createId("request"),
    kind: "person.question",
    status: "declined",
    presentation: {
      kind: "form",
      title: "Decision",
      fields: [{ id: "one", prompt: "Which?", secret: false }],
    },
  } as Request;
  expect(questionResult(request, true)).toMatchObject({
    status: "declined",
    replayed: true,
    next: "Dismissed without an answer.",
    question: { outcome: "dismissed", answers: [{ answer: [] }] },
  });
  const answer = {
    ...request,
    status: "fulfilled",
    response: { kind: "form", answers: { one: ["plugin_search"] } },
  } as Request;
  expect(questionResult(answer, false)).toMatchObject({
    next: "The person answered.",
    question: { outcome: "answered", answers: [{ answer: ["plugin_search"] }] },
  });
});

it("reads only a pending Request as waiting, never one that already ended", () => {
  const requestId = createId("request");
  const pending = new OpensteerError({
    code: "conflict",
    reason: "asks-person",
    message: "This waits for the person in Opensteer.",
    details: { requestId, waitingFor: "person-action" },
  });
  expect(taskChangeReceipt(pending)).toMatchObject({
    status: "pending",
    requestId,
    waitingFor: "person-action",
  });
  for (const reason of ["request-settled", "person-declined"])
    expect(
      taskChangeReceipt(
        new OpensteerError({
          code: "conflict",
          reason,
          message: "Its Request was withdrawn. Nothing ran.",
          details: { requestId, status: "withdrawn" },
        }),
      ),
      reason,
    ).toBeUndefined();
});
