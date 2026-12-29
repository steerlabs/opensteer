import type { BrowserSignInRequestResponse } from "@opensteer/protocol/browser-sources";
import { createBrowserSessionId } from "@opensteer/protocol";
import { createHash } from "node:crypto";
import {
  DeviceIdSchema,
  excludedBrowsers,
  type AgentGrant,
  MessageContentSchema,
  OpensteerError,
  PendingRequestSchema,
  RequestSchema,
  createId,
} from "@opensteer/core";
import type { Request } from "@opensteer/core";
import type { OpensteerStore } from "@opensteer/database";
import type { CommandService } from "@opensteer/orchestration";
import { describe, expect, it, vi } from "vitest";
import {
  ContinuationService,
  answerAttachments,
  continuationMessage,
} from "./continuation-service.js";
const now = "2026-08-22T12:00:00.000Z";
const ownerId = createId("user");
const threadId = createId("thread");

describe("ContinuationService", () => {
  it("uses a human-settled reference and a different key when later outcomes from the same Run arrive", async () => {
    const answered = RequestSchema.parse({
      ...fulfilledRequest("browser.access"),
      settlementProvenance: {
        sessionId: createId("authSession"),
        deviceLabel: "Test phone",
      },
    });
    const cancelled = RequestSchema.parse({
      ...fulfilledRequest("browser.access"),
      originatingRunId: answered.originatingRunId,
      createdAt: "2026-08-21T12:00:00.000Z",
      status: "cancelled",
      cancellationReason: "resource-deleted",
      response: null,
      resolvedBy: null,
    });
    const automatic = {
      ...fulfilledRequest("browser.access"),
      originatingRunId: answered.originatingRunId,
      createdAt: "2026-08-21T13:00:00.000Z",
    };
    const fixture = makeService([cancelled, automatic, answered]);
    fixture.service.notify();
    await fixture.service.close();
    expect(fixture.enqueueThreadInput).toHaveBeenCalledOnce();
    expect(fixture.enqueueThreadInput.mock.calls[0]![0].source.referenceId).toBe(answered.id);
    expect(fixture.enqueueThreadInput.mock.calls[0]![0].content[0].text).toContain(
      "cancelled (resource-deleted)",
    );
    const later = makeService([answered]);
    later.service.notify();
    await later.service.close();
    expect(later.enqueueThreadInput.mock.calls[0]![0].idempotencyKey).not.toBe(
      fixture.enqueueThreadInput.mock.calls[0]![0].idempotencyKey,
    );
  });
  it("holds all a Run's outcomes while a sign-in is still publishing", async () => {
    const answered = fulfilledRequest("browser.access");
    const signIn = RequestSchema.parse({
      ...answered,
      id: createId("request"),
      kind: "browser.password-sign-in",
      payload: {
        scope: "personal",
        permissionVersion: 6,
        kind: "browser.password-sign-in",
        computerName: "Test Mac",
        runnerId: createId("runner"),
        expiresAt: now,
        operationId: crypto.randomUUID(),
        reason: "Read email",

        site: "https://example.com",
      },
    });
    const fixture = makeService([answered, signIn], {
      passwordSignIn: () => ({
        publishing: true,
        loginRef: undefined,
      }),
    });
    fixture.service.notify();
    await fixture.service.close();
    expect(fixture.enqueueThreadInput).not.toHaveBeenCalled();
    expect(fixture.recordContinuationAttempt).not.toHaveBeenCalled();
  });
  it("reads a sign-in's publication only once its Request is settled", async () => {
    const answered = fulfilledRequest("browser.access");
    const pending = RequestSchema.parse({
      ...answered,
      kind: "browser.password-sign-in",
      payload: {
        scope: "personal",
        permissionVersion: 6,
        kind: "browser.password-sign-in",
        computerName: "Test Mac",
        runnerId: createId("runner"),
        expiresAt: now,
        operationId: crypto.randomUUID(),
        reason: "Read email",

        site: "https://example.com",
      },
      resolvedAt: null,
      resolvedBy: null,
      response: null,
      status: "pending",
    });
    const passwordSignIn = vi.fn(() => ({
      publishing: false as const,
      loginRef: undefined,
    }));
    const fixture = makeService([], {
      passwordSignIn,
    });
    await expect(fixture.service.outcome(pending)).resolves.toBeNull();
    expect(passwordSignIn).not.toHaveBeenCalled();
    await fixture.service.close();
  });
  it("batches a Run's outcomes, retaining siblings when one outcome cannot be rendered", async () => {
    const first = fulfilledRequest("browser.access");
    const second = {
      ...fulfilledRequest("integration.access"),
      originatingRunId: first.originatingRunId,
    };
    const broken = RequestSchema.parse({
      ...fulfilledRequest("browser.access"),
      originatingRunId: first.originatingRunId,
      kind: "browser.sign-in",
      payload: {
        kind: "browser.sign-in",
        reason: "Sign in",
        site: "https://example.com",
        sessionId: createBrowserSessionId(),
      },
    });
    const fixture = makeService([second, first, broken]);
    fixture.service.notify();
    await fixture.service.close();
    expect(fixture.enqueueThreadInput).toHaveBeenCalledOnce();
    const input = fixture.enqueueThreadInput.mock.calls[0]![0];
    expect(input.idempotencyKey).toMatch(/^request-continuation:[a-f0-9]{64}$/);
    expect(input.content[0].text).toContain(first.id);
    expect(input.content[0].text).toContain(second.id);
    expect(input.content[0].text).toContain(broken.id);
    expect(input.content[0].text).not.toMatch(/opensteer_request_answer|browser_profile_list/u);
    expect(fixture.recordContinuationAttempt).toHaveBeenCalledTimes(3);
  });

  it("drains every durable kind through one outbox and one idempotency shape", async () => {
    const requests = [
      fulfilledRequest("browser.access"),
      fulfilledRequest("integration.access"),
      fulfilledRequest("person.question"),
    ];
    const fixture = makeService(requests, {
      enqueueThreadInput: vi
        .fn()
        .mockResolvedValueOnce(delivery("pending"))
        .mockResolvedValueOnce(delivery("run-queued"))
        .mockResolvedValueOnce(delivery("steering"))
        .mockResolvedValueOnce(delivery("pending")),
    });
    fixture.service.notify();
    await fixture.service.close();
    expect(fixture.enqueueThreadInput).toHaveBeenCalledTimes(3);
    for (const request of requests) {
      expect(fixture.enqueueThreadInput).toHaveBeenCalledWith(
        expect.objectContaining({
          idempotencyKey: `request-continuation:${createHash("sha256")
            .update(JSON.stringify([request.id]))
            .digest("hex")}`,
          requestedBy: request.requestedBy,
          source: {
            cause: "request-resolved",
            kind: "platform",
            referenceId: request.id,
            sourceRunId: request.originatingRunId,
          },
          threadId: request.originatingThreadId,
        }),
      );
      expect(fixture.recordContinuationAttempt).toHaveBeenCalledWith({
        reason: null,
        requestId: request.id,
        status: "queued",
      });
    }
    expect(fixture.errors).toEqual([]);
  });
  it("drains a notification received while the previous drain is still busy", async () => {
    const fixture = makeService([fulfilledRequest("browser.access")]);
    const listed =
      Promise.withResolvers<Awaited<ReturnType<typeof fixture.listPendingContinuations>>>();
    fixture.listPendingContinuations.mockReturnValueOnce(listed.promise);
    fixture.service.notify();
    try {
      expect(fixture.listPendingContinuations).toHaveBeenCalledOnce();
      fixture.service.notify();
      listed.resolve([]);
      await vi.waitFor(() => expect(fixture.enqueueThreadInput).toHaveBeenCalledOnce(), {
        timeout: 1_000,
      });
      expect(fixture.listPendingContinuations).toHaveBeenCalledTimes(2);
    } finally {
      listed.resolve([]);
      await fixture.service.close();
    }
  });
  it("backs off when a due continuation cannot be listed, instead of looping", async () => {
    vi.useFakeTimers();
    try {
      // Due by the deadline query, yet the listing returns nothing (a filter the
      // two do not share): the pass delivered nothing, so it must not rerun.
      let reads = 0;
      const fixture = makeService([], {
        nextContinuationDeadline: async () => (++reads > 20 ? null : new Date(Date.now() - 1)),
      });
      fixture.service.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(fixture.listPendingContinuations).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(4_999);
      expect(fixture.listPendingContinuations).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      expect(fixture.listPendingContinuations).toHaveBeenCalledTimes(2);
      await fixture.service.close();
    } finally {
      vi.useRealTimers();
    }
  });
  it("judges an unattempted row at the round's own time and backs off when none was listed", async () => {
    vi.useFakeTimers();
    try {
      // The store says an unattempted row is due at the time it is asked
      // about; asked without one, it would read its own, later clock.
      const asked: Date[] = [];
      const fixture = makeService([], {
        nextContinuationDeadline: async (_retryMs, _excluded, asOf) => {
          asked.push(asOf);
          return asOf ?? new Date(Date.now() + 1);
        },
      });
      fixture.service.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(asked).toEqual([new Date(Date.now())]);
      await vi.advanceTimersByTimeAsync(4_999);
      expect(fixture.listPendingContinuations).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      expect(fixture.listPendingContinuations).toHaveBeenCalledTimes(2);
      await fixture.service.close();
    } finally {
      vi.useRealTimers();
    }
  });
  it("settles a Trigger-originated Request without delivering any continuation", async () => {
    const triggerRequest = triggerOriginatedRequest();
    const runRequest = fulfilledRequest("integration.access");
    const fixture = makeService([triggerRequest, runRequest], {
      enqueueThreadInput: vi.fn().mockResolvedValue(delivery("run-queued")),
    });
    fixture.service.notify();
    await fixture.service.close();
    expect(fixture.enqueueThreadInput).toHaveBeenCalledOnce();
    expect(fixture.enqueueThreadInput).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: runRequest.originatingThreadId,
      }),
    );
    expect(fixture.recordContinuationAttempt).toHaveBeenCalledWith({
      reason: expect.stringContaining("Trigger-originated Requests receive no continuation"),
      requestId: triggerRequest.id,
      status: "undeliverable",
    });
    expect(fixture.errors).toEqual([]);
  });
  it.each([
    { code: "timeout", message: "Thread admission timed out", retryable: true } as const,
    // The task's next Run makes room, so the answer is not lost.
    { code: "resource_exhausted", message: "A task can hold at most 100 inputs" } as const,
  ])("leaves a transient failure waiting and goes on with sibling rows: $code", async (reason) => {
    const failure = new OpensteerError(reason);
    const requests = [fulfilledRequest("integration.access"), fulfilledRequest("browser.access")];
    const fixture = makeService(requests, {
      enqueueThreadInput: vi
        .fn()
        .mockRejectedValueOnce(failure)
        .mockResolvedValue(delivery("run-queued")),
    });
    fixture.service.notify();
    await fixture.service.close();
    expect(fixture.recordContinuationAttempt).toHaveBeenCalledTimes(2);
    expect(fixture.recordContinuationAttempt).toHaveBeenCalledWith({
      reason: null,
      requestId: requests[0]!.id,
      status: "waiting",
    });
    expect(fixture.recordContinuationAttempt).toHaveBeenCalledWith({
      reason: null,
      requestId: requests[1]!.id,
      status: "queued",
    });
    expect(fixture.errors).toEqual([failure]);
  });
  it("settles a permanently unreachable originating Thread", async () => {
    const failure = new OpensteerError({
      code: "conflict",
      message: "Archived tasks cannot run",
    });
    const request = fulfilledRequest("browser.access");
    const fixture = makeService([request], {
      enqueueThreadInput: vi.fn().mockRejectedValueOnce(failure),
    });
    fixture.service.notify();
    await fixture.service.close();
    expect(fixture.recordContinuationAttempt).toHaveBeenCalledWith({
      reason: "Archived tasks cannot run",
      requestId: request.id,
      status: "undeliverable",
    });
    expect(fixture.errors).toEqual([]);
  });
});
describe("continuationMessage", () => {
  it("marks a cancelled Thread input as undeliverable instead of queued", async () => {
    const request = fulfilledRequest("person.question");
    const fixture = makeService([request], {
      enqueueThreadInput: vi.fn(async () => delivery("cancelled")),
    });
    fixture.service.notify();
    await fixture.service.close();
    expect(fixture.recordContinuationAttempt).toHaveBeenCalledOnce();
    expect(fixture.recordContinuationAttempt).toHaveBeenCalledWith({
      reason: "Continuation delivery was cancelled by Thread input admission",
      requestId: request.id,
      status: "undeliverable",
    });
    expect(fixture.recordContinuationAttempt).not.toHaveBeenCalledWith(
      expect.objectContaining({
        status: "queued",
      }),
    );
    expect(fixture.errors).toEqual([]);
  });
});
describe("continuationMessage", () => {
  it("says how a kind of Request no longer asked was settled", () => {
    for (const kind of ["integration.access", "device.access", "computer.app.access"] as const) {
      const settled = fulfilledRequest("integration.access");
      const former = (status: "declined" | "fulfilled") =>
        continuationMessage(RequestSchema.parse({ ...settled, kind, payload: { kind }, status }));
      expect(former("fulfilled")).toContain("was allowed. Check what you can use now");
      expect(former("declined")).toContain("was declined. Check what you can use now");
    }
  });
  it("gives long answers a message each, and says when one alone is too long for any", async () => {
    const originatingRunId = createId("run");
    const answered = (lengths: readonly number[], character = "x") =>
      RequestSchema.parse({
        ...fulfilledRequest("person.question"),
        originatingRunId,
        settlement: undefined,
        presentation: {
          kind: "form",
          title: "Paste the logs",
          fields: lengths.map((_, index) => ({
            custom: true,
            id: `log_${index}`,
            multiSelect: false,
            prompt: `Log ${index}`,
            secret: false,
          })),
        },
        response: {
          kind: "form",
          answers: Object.fromEntries(
            lengths.map((length, index) => [`log_${index}`, [character.repeat(length)]]),
          ),
        },
      });
    const texts = async (...requests: Request[]) => {
      const fixture = makeService(requests);
      fixture.service.notify();
      await fixture.service.close();
      expect(fixture.errors).toEqual([]);
      return fixture.enqueueThreadInput.mock.calls.map(([input]) => {
        const [part] = MessageContentSchema.parse(input.content);
        return part!.type === "text" ? part!.text : "";
      });
    };
    const written = (text: string) => text.split("x").length - 1;
    // Together as long as they fit: what a message is sent under is made of the answers in it.
    expect((await texts(answered([90_000]), answered([90_000]))).map(written)).toEqual([180_000]);
    expect(
      (await texts(answered([90_000, 90_000]), answered([90_000, 90_000]))).map(written),
    ).toEqual([180_000, 180_000]);
    // A message is also held to its bytes, of which these take three each.
    const wide = [answered([90_000], "日"), answered([90_000], "日")];
    expect((await texts(...wide)).map((text) => text.split("日").length - 1)).toEqual([
      90_000, 90_000,
    ]);
    const tooLong = answered([90_000, 90_000, 90_000]);
    expect(await texts(tooLong)).toEqual([
      `The person answered Request ${tooLong.id} with more text than a message can hold, so none of it is here. Ask for it as a file.`,
    ]);
  });
  it("tells the agent each answer to its question, chosen or typed", async () => {
    const question = PendingRequestSchema.parse({
      callId: crypto.randomUUID(),
      cancellationReason: null,
      createdAt: now,
      id: createId("request"),
      kind: "person.question",
      mode: "durable",
      originatingOccurrenceId: null,
      originatingRunId: createId("run"),
      originatingThreadId: threadId,
      payload: { kind: "person.question" },
      presentation: {
        kind: "form",
        title: "Reply to Sarah?",
        fields: [
          {
            choices: [
              { label: "Send it", value: "Send it" },
              { label: "Not yet", value: "Not yet" },
            ],
            custom: true,
            id: "question_1",
            multiSelect: false,
            prompt: "Send this reply?",
            secret: false,
          },
          {
            custom: true,
            id: "question_2",
            multiSelect: false,
            prompt: "Anything to add?",
            secret: false,
          },
        ],
      },
      requestedBy: ownerId,
      requiredActor: "requester",
      resolvedAt: null,
      resolvedBy: null,
      response: null,
      status: "pending",
    });
    const settled = { resolvedAt: now, resolvedBy: ownerId };
    const answered = RequestSchema.parse({
      ...question,
      ...settled,
      status: "fulfilled",
      response: {
        kind: "form",
        answers: { question_1: ["Wait until Friday"], question_2: ["Thank her"] },
      },
    });
    expect(continuationMessage(answered)).toBe(
      [
        `The person answered your question "Reply to Sarah?" (Request ${question.id}):`,
        "- Send this reply?",
        '  Answer: "Wait until Friday"',
        "- Anything to add?",
        '  Answer: "Thank her"',
        "Continue with what they said.",
      ].join("\n"),
    );
    const passport = {
      artifactId: createId("attachment"),
      mediaType: "image/jpeg",
      name: "passport.jpg",
      sizeBytes: 2_048,
      type: "artifact" as const,
    };
    const withFiles = RequestSchema.parse({
      ...question,
      ...settled,
      presentation: {
        ...question.presentation,
        fields:
          question.presentation.kind === "form"
            ? question.presentation.fields.map((field) => ({ ...field, attachments: true }))
            : [],
      },
      status: "fulfilled",
      response: {
        kind: "form",
        answers: { question_1: ["Send it"] },
        attachments: { question_2: [passport] },
      },
    });
    expect(continuationMessage(withFiles)).toBe(
      [
        `The person answered your question "Reply to Sarah?" (Request ${question.id}):`,
        "- Send this reply?",
        '  Answer: "Send it"',
        "- Anything to add?",
        "  Attached: passport.jpg (image/jpeg)",
        "Their attached files come with this message. Continue with what they said and sent.",
      ].join("\n"),
    );
    expect(answerAttachments(withFiles)).toEqual([passport]);
    expect(answerAttachments(answered)).toEqual([]);
    // The files go out as the continuation's own content, as a message's attachments do.
    const service = makeService([withFiles]);
    service.service.notify();
    await service.service.close();
    expect(service.enqueueThreadInput.mock.calls[0]![0].content.slice(1)).toEqual([passport]);
    // Two answers' files may not fit one message together: each goes in its own,
    // and the answer without files goes with the first.
    const visa = { ...passport, artifactId: createId("attachment"), name: "visa.jpg" };
    const second = RequestSchema.parse({
      ...withFiles,
      createdAt: "2026-08-22T12:05:00.000Z",
      id: createId("request"),
      response: { kind: "form", answers: {}, attachments: { question_2: [visa] } },
    });
    const split = makeService([answered, withFiles, second]);
    split.service.notify();
    await split.service.close();
    const sent = split.enqueueThreadInput.mock.calls.map(([input]) => input);
    expect(sent.map((input) => input.content.slice(1))).toEqual([[passport], [visa]]);
    expect(sent[0].content[0].text).toContain('Answer: "Wait until Friday"');
    expect(sent[1].content[0].text).toContain("visa.jpg (image/jpeg)");
    expect(sent[0].idempotencyKey).not.toBe(sent[1].idempotencyKey);
    expect(split.recordContinuationAttempt).toHaveBeenCalledTimes(3);
    const dismissed = RequestSchema.parse({
      ...question,
      ...settled,
      status: "declined",
      response: { kind: "external", value: { decision: "declined" } },
    });
    expect(continuationMessage(dismissed)).toContain(
      'dismissed your question "Reply to Sarah?" without answering',
    );
  });
  it("brings what the agent showed with its question to an answer that comes later", async () => {
    // Since it asked, the task may have started fresh: a "Send it" without its draft is no approval
    // of anything the agent still has.
    const draft = "Hi Sarah,\n\nyour lights ship on **Friday**.\n\nHalden Lights";
    const ask = (detail?: string): Request => ({
      ...RequestSchema.parse({
        ...fulfilledRequest("browser.access"),
        kind: "person.question",
        payload: { kind: "person.question" },
        presentation: {
          kind: "form",
          title: "Reply to Sarah?",
          ...(detail === undefined ? {} : { detail }),
          fields: [
            {
              choices: [
                { label: "Send it", value: "Send it" },
                { label: "Not yet", value: "Not yet" },
              ],
              custom: true,
              id: "question_1",
              multiSelect: false,
              prompt: "Send this reply?",
              secret: false,
            },
          ],
        },
        response: { kind: "form", answers: { question_1: ["Send it"] } },
      }),
    });
    const delivered = async (request: Request) => {
      const fixture = makeService([request]);
      fixture.service.notify();
      await fixture.service.close();
      expect(fixture.errors).toEqual([]);
      return fixture.enqueueThreadInput.mock.calls[0]![0].content[0].text as string;
    };
    const answered = ask(draft);
    const late = await delivered(answered);
    expect(late).toContain('Answer: "Send it"');
    expect(late).toContain(draft);
    // The call that still waits wrote it a moment ago, so its result does not repeat it.
    const held = makeService([answered]);
    expect((await held.service.outcome(answered))!.text).not.toContain(draft);
    await held.service.close();
    const plain = ask();
    expect(await delivered(plain)).toBe(continuationMessage(plain));
  });

  it("says a Chrome Request found nothing to copy without steering the agent", async () => {
    const message = continuationMessage(browserSignInRequest({ outcome: "not-signed-in" }));
    expect(message).toContain("did not decline");
    expect(message).toContain("nothing was copied");
  });

  it("tells the agent to try another sign-in path when the person skips an unreachable Chrome", async () => {
    const message = continuationMessage(browserSignInRequest({ outcome: "chrome-unreachable" }));
    expect(message).toContain("did not decline");
    expect(message).toContain("saved_login_request");
  });
  it("names a chosen browser in the continuation only when the task may use it", async () => {
    const profile = { id: createId("browserProfile"), name: "Travel" };
    const request = RequestSchema.parse({
      ...fulfilledRequest("browser.access"),
      response: { kind: "external", value: { decision: "fulfilled", profile } },
    });
    const text = async (grant: AgentGrant | null) => {
      const fixture = makeService([request], { grant });
      fixture.service.notify();
      await fixture.service.close();
      expect(fixture.errors).toEqual([]);
      return fixture.enqueueThreadInput.mock.calls[0]![0].content[0].text as string;
    };
    const hidden = await text({ scope: "everything", [excludedBrowsers]: new Set([profile.id]) });
    expect.soft(hidden).not.toContain(profile.id);
    expect.soft(hidden).not.toContain(profile.name);
    expect.soft(await text(null)).not.toContain(profile.id);
    expect.soft(await text({ scope: "everything" })).toContain(profile.id);
  });

  it.each(["browser.access"] as const)(
    "names the exact Host-recorded profile for %s",
    async (kind) => {
      const profile = {
        id: createId("browserProfile"),
        name: 'Owner "renamed" work',
      };
      const request = RequestSchema.parse({
        ...fulfilledRequest(kind),
        response: {
          kind: "external",
          value: {
            decision: "fulfilled",
            profile,
          },
        },
      });
      expect(continuationMessage(request)).toBe(
        kind === "browser.access"
          ? String.raw`Request ${request.id} was fulfilled. The person chose browser profile "Owner \"renamed\" work" (${profile.id}). Open a page with tab_open({url,profileId:"${profile.id}"}).`
          : `Request ${request.id} is historical. Open a named browser profile before signing in, or ask for one with access_request; Guest sign-ins cannot be saved.`,
      );
    },
  );
  it.each(["browser.access"] as const)(
    "does not guess the profile for historical %s rows",
    async (kind) => {
      const request = fulfilledRequest(kind);
      expect(continuationMessage(request)).toBe(
        kind === "browser.access"
          ? `Request ${request.id} was fulfilled. Profile access is approved. Check available profiles with browser_profile_list.`
          : `Request ${request.id} is historical. Open a named browser profile before signing in, or ask for one with access_request; Guest sign-ins cannot be saved.`,
      );
    },
  );
  it.each(["browser.access"] as const)("preserves the declined %s text", async (kind) => {
    const request = RequestSchema.parse({
      ...fulfilledRequest(kind),
      response: {
        kind: "external",
        value: {
          decision: "declined",
        },
      },
      status: "declined",
    });
    expect(continuationMessage(request)).toBe(
      kind === "browser.access"
        ? `Request ${request.id} was declined by the user. Existing profile access is unchanged. Check available profiles with browser_profile_list.`
        : `Request ${request.id} is historical. Open a named browser profile before signing in, or ask for one with access_request; Guest sign-ins cannot be saved.`,
    );
  });
  it.each([
    {
      outcome: "interrupted",
    },
    {
      outcome: "expired",
    },
    {
      outcome: "unavailable",
      reason: "not-responding",
    },
  ])("describes a recoverable Passwords result honestly: %o", async (value) => {
    const request = RequestSchema.parse({
      ...fulfilledRequest("browser.access"),
      kind: "browser.password-sign-in",
      payload: {
        scope: "personal",
        permissionVersion: 6,
        kind: "browser.password-sign-in",
        computerName: "Test Mac",
        expiresAt: now,
        operationId: crypto.randomUUID(),
        reason: "Read the invoice",
        runnerId: createId("runner"),

        site: "https://example.com",
      },
      response: {
        kind: "external",
        value,
      },
    });
    const message = continuationMessage(request);
    expect(message).not.toContain("open a fresh Browser Session");
    expect(message).not.toContain("because Opensteer Passwords stopped answering");
    expect(message).not.toContain("the user did not sign in another way");
    expect(message).toContain("saved_login_request again");
  });
  it("uses the live personal ref on every surface without inventing a session", async () => {
    const request = RequestSchema.parse({
      ...fulfilledRequest("browser.access"),
      kind: "browser.password-sign-in",
      payload: {
        kind: "browser.password-sign-in",
        scope: "personal",
        permissionVersion: 6,
        computerName: "Vault Mac",
        expiresAt: now,
        operationId: crypto.randomUUID(),
        reason: "Read invoice",
        runnerId: createId("runner"),
        site: "https://example.com",
      },
      response: {
        kind: "external",
        value: {
          outcome: "authorized",
          account: "masked",
        },
      },
    });
    const loginRef = "lgn_" + "1".repeat(32);
    const message = continuationMessage(request, loginRef);
    expect(message).toContain(loginRef);
    expect(message).toContain("type");
    expect(message).toContain("fillLogin");
    expect(message).not.toContain("Browser Session undefined");
    expect(continuationMessage(request)).toContain("saved_login_request again");
  });
});
function browserSignInRequest(value: BrowserSignInRequestResponse) {
  return RequestSchema.parse({
    ...fulfilledRequest("browser.access"),
    kind: "browser.sign-in",
    payload: {
      kind: "browser.sign-in",
      reason: "Pull this month's spend",
      sessionId: `bsn_${crypto.randomUUID()}`,
      site: "https://brex.com",
    },
    response: {
      kind: "external",
      value,
    },
  });
}
function makeService(
  requests: readonly Request[],
  options: {
    grant?: AgentGrant | null;
    enqueueThreadInput?: ReturnType<typeof vi.fn>;
    passwordSignIn?: ConstructorParameters<typeof ContinuationService>[0]["passwordSignIn"];
    nextContinuationDeadline?: (
      retryMs: number,
      excludedRuns: ReadonlySet<unknown>,
      asOf: Date,
    ) => Promise<Date | null>;
  } = {},
) {
  const errors: unknown[] = [];
  const enqueueThreadInput = options.enqueueThreadInput ?? vi.fn(async () => delivery("pending"));
  const recordContinuationAttempt = vi.fn(async () => true);
  const listPendingContinuations = vi.fn(async () =>
    requests.map((request) => ({
      attemptedAt: null,
      reason: null,
      request,
      status: "waiting" as const,
    })),
  );
  const service = new ContinuationService({
    commands: {
      enqueueThreadInput,
    } as unknown as Pick<CommandService, "enqueueThreadInput">,
    ...(options.passwordSignIn
      ? {
          passwordSignIn: options.passwordSignIn,
        }
      : {}),
    onError: (error) => errors.push(error),
    requests: {
      continuationGrant: async () => options.grant,
      get: async (id: Request["id"]) => requests.find((request) => request.id === id) ?? null,
      listPendingContinuations,
      nextContinuationDeadline: options.nextContinuationDeadline ?? (async () => null),
      recordContinuationAttempt,
    } as unknown as Pick<
      OpensteerStore["requests"],
      | "listPendingContinuations"
      | "nextContinuationDeadline"
      | "recordContinuationAttempt"
      | "get"
      | "continuationGrant"
    >,
  });
  return {
    enqueueThreadInput,
    errors,
    listPendingContinuations,
    recordContinuationAttempt,
    service,
  };
}
function delivery(disposition: "cancelled" | "pending" | "run-queued" | "steering") {
  return {
    disposition,
  };
}

/** The same durable Request, opened by a Trigger Occurrence instead of a Run. */
function triggerOriginatedRequest(): Request {
  return RequestSchema.parse({
    ...fulfilledRequest("integration.access"),
    originatingOccurrenceId: createId("triggerOccurrence"),
    originatingRunId: null,
  });
}
const testMac = DeviceIdSchema.parse(createId("runner"));
const fullDiskAccessNeeded = {
  mode: "device-report",
  subjectKind: "device-needs",
  deviceId: testMac,
  deviceName: "Test Mac",
  needs: [
    {
      kind: "os-permission",
      deviceId: testMac,
      deviceName: "Test Mac",
      permission: "full-disk-access",
      state: "denied",
      settledOn: "device",
    },
  ],
};
function fulfilledRequest(kind: "browser.access" | "integration.access" | "person.question") {
  const pending = PendingRequestSchema.parse({
    callId: crypto.randomUUID(),
    cancellationReason: null,
    createdAt: now,
    id: createId("request"),
    kind,
    ...(kind === "person.question" ? { settlement: fullDiskAccessNeeded } : {}),
    mode: "durable",
    originatingOccurrenceId: null,
    originatingRunId: createId("run"),
    originatingThreadId: threadId,
    payload: payloadFor(kind),
    presentation: {
      kind: "external",
      subject: { id: threadId, kind: "thread" },
      title: "Request",
    },
    requestedBy: ownerId,
    requiredActor: "requester",
    resolvedAt: null,
    resolvedBy: null,
    response: null,
    status: "pending",
  });
  return RequestSchema.parse({
    ...pending,
    resolvedAt: now,
    resolvedBy: ownerId,
    response: {
      kind: "external",
      value: {
        connectionId: null,
        decision: "fulfilled",
      },
    },
    status: "fulfilled",
  });
}
function payloadFor(kind: "browser.access" | "integration.access" | "person.question") {
  switch (kind) {
    case "browser.access":
      return {
        kind,
        reason: "Need the portal",
        suggestion: {
          kind: "user_choice" as const,
        },
      };
    case "integration.access":
    case "person.question":
      return { kind };
  }
}
