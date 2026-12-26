// What each permission asks for, and how Copilot takes the answer, follow T3 Code's Copilot provider.
import type {
  PermissionDecisionContext,
  PermissionHandlerInvocation,
  PermissionRequest,
  PermissionRequestResult,
  UserInputRequest,
} from "@microsoft/copilot-sdk";
import {
  OpensteerError,
  type PendingRequest,
  type RequestFormAnswers,
  type RequestResponse,
  type ThreadAccessMode,
} from "@opensteer/core";
import { boundedDenialNote } from "@opensteer/harness";

export const opensteerMcpServer = "opensteer";

type Presentation = PendingRequest["presentation"];
type PromptRequest = NonNullable<PermissionHandlerInvocation["promptRequest"]>;
type SessionGrant = Extract<
  PermissionRequestResult,
  { kind: "approve-for-session" | "approve-read-only-for-session" }
>;
/** Marks an answer as the person's own, which Copilot's review otherwise does not count as consent. */
export const personAnswered: PermissionDecisionContext = {
  outcome: "prompted_user",
  responseCapability: "interactive",
  source: "human_response",
  surface: "sdk",
};

/** Edits-only adds a write rule to Copilot's manual mode. */
export function copilotPermissionMode(mode: ThreadAccessMode) {
  switch (mode) {
    case "full-access":
      return "allow-all" as const;
    case "auto":
      return "assisted" as const;
    case "auto-accept-edits":
    case "approval-required":
      return "manual" as const;
  }
}

interface Approval {
  readonly detail: string;
  /** What "for this session" would allow; absent when Copilot cannot remember the answer. */
  readonly grant?: SessionGrant;
  readonly title: string;
}

function describe(prompt: PromptRequest | undefined): Approval {
  switch (prompt?.kind) {
    case "commands":
      return {
        detail: lines(prompt.fullCommandText, prompt.warning ?? prompt.intention),
        ...(prompt.canOfferSessionApproval && prompt.commandIdentifiers.length > 0
          ? {
              grant: {
                approval: { commandIdentifiers: prompt.commandIdentifiers, kind: "commands" },
                kind: "approve-for-session",
              },
            }
          : {}),
        title: "Allow this command?",
      };
    case "write":
      return {
        detail: lines(prompt.fileName, prompt.intention, prompt.diff),
        ...(prompt.canOfferSessionApproval
          ? { grant: { approval: { kind: "write" }, kind: "approve-for-session" } }
          : {}),
        title: "Allow this edit?",
      };
    case "read":
      return {
        detail: lines(prompt.path, prompt.intention),
        grant: { approval: { kind: "read" }, kind: "approve-for-session" },
        title: "Allow reading this file?",
      };
    case "path": {
      const [first, ...others] = prompt.readOnlyDirectories ?? [];
      return {
        detail: lines(
          prompt.fullCommandText,
          ...prompt.paths,
          prompt.intention ?? "Outside this task's folders",
        ),
        grant:
          first === undefined
            ? { kind: "approve-for-session" }
            : { directories: [first, ...others], kind: "approve-read-only-for-session" },
        title: "Allow access outside this task's folders?",
      };
    }
    case "mcp":
      return {
        detail: lines(
          prompt.serverDisplayName ?? prompt.serverName,
          prompt.args === undefined ? undefined : JSON.stringify(prompt.args, null, 2),
        ),
        grant: {
          approval: { kind: "mcp", serverName: prompt.serverName, toolName: prompt.toolName },
          kind: "approve-for-session",
        },
        title: `Allow ${prompt.toolTitle || prompt.toolName}?`,
      };
    case "url": {
      const domain = URL.parse(prompt.url)?.hostname;
      return {
        detail: lines(
          prompt.url,
          prompt.redirectedFrom === undefined
            ? prompt.intention
            : `Redirected from ${prompt.redirectedFrom}`,
        ),
        ...(domain ? { grant: { domain, kind: "approve-for-session" } } : {}),
        title: "Allow opening this page?",
      };
    }
    case "memory":
      return {
        detail: lines(prompt.fact, prompt.reason),
        grant: { approval: { kind: "memory" }, kind: "approve-for-session" },
        title: "Let Copilot remember this?",
      };
    case "custom-tool":
      return {
        detail: lines(prompt.toolDescription),
        grant: {
          approval: { kind: "custom-tool", toolName: prompt.toolName },
          kind: "approve-for-session",
        },
        title: `Allow ${prompt.toolName}?`,
      };
    case "hook":
      return { detail: lines(prompt.hookMessage), title: `Allow ${prompt.toolName}?` };
    default:
      return {
        detail: lines(prompt === undefined ? undefined : JSON.stringify(prompt, null, 2)),
        title: "GitHub Copilot asks for permission",
      };
  }
}

const lines = (...parts: readonly (string | undefined)[]) =>
  parts.flatMap((part) => (part?.trim() ? [part.trim()] : [])).join("\n");

function sandboxEscalation(request: PermissionRequest): string | undefined {
  if (!("requestSandboxBypass" in request) || request.requestSandboxBypass !== true)
    return undefined;
  const why = "requestSandboxBypassReason" in request ? request.requestSandboxBypassReason : "";
  return `Runs outside Copilot's sandbox. ${typeof why === "string" ? why : ""}`.trim();
}

export interface CopilotApproval {
  readonly presentation: Presentation;
  /** Copilot's answer to the option the person chose. */
  readonly result: (response: RequestResponse) => PermissionRequestResult;
}

const allowOnce = "allow-once";
const allowForSession = "allow-for-session";
const decline = "decline";

export function copilotApproval(
  request: PermissionRequest,
  invocation: PermissionHandlerInvocation,
): CopilotApproval {
  const { detail, grant: offered, title } = describe(invocation.promptRequest);
  const review = invocation.assistedApprovalAssessment;
  // Company policy and leaving the sandbox are asked about every time.
  const grant = invocation.requiresHumanApproval === true ? undefined : offered;
  return {
    presentation: {
      detail: lines(
        sandboxEscalation(request),
        review?.status === "completed" ? review.rationale : undefined,
        detail,
      ).slice(0, 20_000),
      kind: "choice",
      options: [
        { hint: "allow-once", id: allowOnce, label: "Allow once" },
        ...(grant
          ? [{ hint: "allow-for-run" as const, id: allowForSession, label: "Allow for this Run" }]
          : []),
        { hint: "reject-once", id: decline, label: "Decline" },
      ],
      risk: "medium",
      title: title.slice(0, 240),
    },
    result: (response) => {
      if (response.kind !== "choice") throw invalidResponse();
      switch (response.optionId) {
        case allowOnce:
          return { kind: "approve-once" };
        case allowForSession:
          if (grant) return grant;
          throw invalidResponse();
        case decline:
          return {
            // Without a reason Copilot treats a refusal as Stop and abandons the turn.
            feedback:
              boundedDenialNote(response.text, {
                maximumBytes: 20_000,
                tooLong: invalidResponse,
              }) ?? "The user declined this action.",
            kind: "reject",
          };
        default:
          throw invalidResponse();
      }
    },
  };
}

const questionId = "answer";

export function copilotQuestion(request: UserInputRequest): Presentation {
  const choices = request.choices?.filter((choice) => choice.trim()) ?? [];
  return {
    fields: [
      {
        ...(choices.length > 0
          ? { choices: choices.map((choice) => ({ label: choice, value: choice })) }
          : {}),
        custom: choices.length === 0 || request.allowFreeform !== false,
        id: questionId,
        multiSelect: false,
        prompt: request.question.trim() || "GitHub Copilot needs your input",
        secret: false,
      },
    ],
    kind: "form",
    title: "More information needed",
  };
}

export function copilotQuestionAnswer(request: UserInputRequest, answers: RequestFormAnswers) {
  const answer = (answers[questionId] ?? []).join(", ").trim();
  if (!answer) throw invalidResponse();
  return { answer, wasFreeform: request.choices?.includes(answer) !== true };
}

export const invalidResponse = () =>
  new OpensteerError({ code: "bad_request", message: "Invalid GitHub Copilot Request response" });
