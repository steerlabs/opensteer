import { commandRequestAnswers, type CommandRequestOutcome, type Request } from "@opensteer/core";

/** The same request as another client could see it after the Home settles it. */
export function mockAccessResults(ask: Request) {
  const base = { ...ask, resolvedAt: ask.createdAt, resolvedBy: ask.requestedBy };
  const fulfilled = (outcome: CommandRequestOutcome): Request => ({
    ...base,
    status: "fulfilled",
    cancellationReason: null,
    response: { kind: "external", value: { decision: "fulfilled" } },
    command: { ...ask.command!, outcome },
  });
  const cancelled = { ...base, status: "cancelled" as const, resolvedBy: null, response: null };
  return {
    declined: {
      ...base,
      status: "declined",
      cancellationReason: null,
      response: { kind: "form", answers: { decision: [commandRequestAnswers.decline] } },
    },
    cancelled: { ...cancelled, cancellationReason: "run-ended" },
    expired: { ...cancelled, cancellationReason: "plugin-expired" },
    withdrawn: { ...base, status: "withdrawn", cancellationReason: null, response: null },
    saving: fulfilled({ status: "running" }),
    saveUnknown: fulfilled({ status: "unknown" }),
    saveFailed: fulfilled({ status: "failed", code: "conflict", message: "Changed." }),
    saved: fulfilled({ status: "done" }),
  } satisfies Record<string, Request>;
}
