import { RequestSchema, type Request } from "@opensteer/core";

/** A question the Home itself asks: no task and no connected agent asked it. */
export function homeAsk(
  id: string,
  prompt: string,
  detail: string,
  choices: readonly string[],
): Request {
  return RequestSchema.parse({
    callId: `home:${id}`,
    cancellationReason: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    id,
    kind: "person.question",
    mode: "durable",
    originatingOccurrenceId: null,
    originatingConnectionId: null,
    originatingHomeKey: "main",
    originatingRunId: null,
    originatingThreadId: null,
    payload: { kind: "person.question" },
    presentation: {
      kind: "form",
      title: "Opensteer asks",
      detail,
      fields: [
        {
          id: "question_1",
          prompt,
          choices: choices.map((label) => ({ label, value: label })),
          custom: false,
          multiSelect: false,
          secret: false,
        },
      ],
    },
    requestedBy: "usr_0192f4a1-0000-4000-8000-000000000001",
    requiredActor: "requester",
    resolvedAt: null,
    resolvedBy: null,
    response: null,
    status: "pending",
  });
}
