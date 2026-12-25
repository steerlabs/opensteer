import { basename } from "node:path";
import { fxSteering } from "../session-capabilities.js";
import { kimiOutcome } from "./kimi.js";
import { devinClientMetadata, devinTasks, devinUpdates, droidForm } from "./registry-extensions.js";
import { OpensteerError, harnessSessionBrokenFailureCode } from "@opensteer/core";
import { isRecord } from "@opensteer/shared/isRecord";
import type {
  AcpNativeHooks,
  AcpNormalizedUpdate,
  AcpProtocolVersion,
  AcpSessionPolicy,
  AcpToolCall,
} from "../types.js";
import { clientCapabilities, clientInfo, initializeDeadlineMs, needsLogin } from "./probe.js";
import { copilotMetadata, copilotUpdates, isCopilotLostSessionError } from "./copilot.js";
import {
  extractFxSubagentUpdate,
  fxReplyFailure,
  fxSessionMetadata,
  fxToolCallWasCancelled,
} from "./fx.js";
import { kiroClientMetadata, kiroTasks, type KiroSession } from "./kiro.js";
import { configureAgent, type AgentIntegration } from "./models.js";

/**
 * Matches known ACP agent integrations by executable basename so `acp-local`
 * registrations pointing at real binaries (`fx`, `kiro-cli`, `kimi`, `copilot`,
 * `devin`, `droid`) automatically inherit their native hooks and capabilities,
 * while arbitrary wrapper aliases (e.g. `node`) remain `"generic"`.
 */
export function integrationFromExecutable(executable: string): AgentIntegration {
  const base = basename(executable.replaceAll("\\", "/"));
  if (/^fx(?:\.(?:exe|cmd|bat))?$/iu.test(base)) return "fx";
  if (/^kiro(?:-cli)?(?:\.(?:exe|cmd|bat))?$/iu.test(base)) return "kiro";
  if (/^kimi(?:-code)?(?:\.(?:exe|cmd|bat))?$/iu.test(base)) return "kimi-code";
  if (/^(?:github-)?copilot(?:-cli)?(?:\.(?:exe|cmd|bat))?$/iu.test(base))
    return "github-copilot-cli";
  if (/^devin(?:-cli|-acp)?(?:\.(?:exe|cmd|bat))?$/iu.test(base)) return "devin";
  if (/^(?:factory-)?droid(?:\.(?:exe|cmd|bat))?$/iu.test(base)) return "factory-droid";
  return "generic";
}

function agentClientCapabilities(id: AgentIntegration): AcpSessionPolicy["clientCapabilities"] {
  switch (id) {
    case "github-copilot-cli":
      return { ...clientCapabilities, metadata: copilotMetadata };
    case "kiro":
      return { ...clientCapabilities, metadata: kiroClientMetadata };
    case "devin":
      return { ...clientCapabilities, metadata: devinClientMetadata, terminal: true };
    default:
      return clientCapabilities;
  }
}

export function agentPolicy(
  id: AgentIntegration,
  version: AcpProtocolVersion = 1,
  kiro?: KiroSession,
): AcpSessionPolicy {
  return {
    clientCapabilities: agentClientCapabilities(id),
    clientInfo,
    eagerAuthentication: false,
    initializeDeadlineMs,
    model: { configure: (...args) => configureAgent(id, ...args, kiro), type: "discovered" },
    negotiateProtocol: true,
    protocolVersion: version,
    resume: "discover",
  };
}

function copilotTasks(call: AcpToolCall): AcpNormalizedUpdate[] {
  const raw = call.rawInput;
  if (!isRecord(raw) || typeof raw.agent_type !== "string" || typeof raw.prompt !== "string") {
    return [];
  }
  const output = isRecord(call.rawOutput) ? call.rawOutput.content : call.rawOutput;
  const title = raw.description ?? raw.agent_type;
  return [
    {
      key: call.id,
      kind: "subagent",
      originCallId: call.id,
      prompt: raw.prompt,
      state:
        call.status === "failed"
          ? "failed"
          : call.status === "completed" && raw.mode !== "background"
            ? "completed"
            : "started",
      ...(typeof title === "string" ? { title } : {}),
      ...(typeof raw.model === "string" ? { model: raw.model } : {}),
      ...(typeof output === "string" ? { result: output } : {}),
    },
  ];
}

export function agentHooks(
  id: AgentIntegration,
  label: string = id,
  kiro?: KiroSession,
): AcpNativeHooks {
  return {
    ...(kiro ? { normalizeUpdate: kiro.normalize, queueSteer: kiro.steer } : {}),
    ...(id === "fx"
      ? {
          isCancelledToolCall: fxToolCallWasCancelled,
          sessionMetadata: () => fxSessionMetadata,
          steerPromptMetadata: (info) => (fxSteering(info) ? { fx: { steer: true } } : undefined),
          watchPromptOutcome:
            () =>
            (result, { reply }) => {
              const error = result.stopReason === "end_turn" ? fxReplyFailure(reply) : undefined;
              return error && { error };
            },
        }
      : {}),
    ...(id === "devin" ? { normalizeUpdate: devinUpdates } : {}),
    ...(id === "kimi-code" ? { watchPromptOutcome: kimiOutcome } : {}),
    ...(id === "factory-droid" ? { extractElicitationForm: droidForm } : {}),
    ...(id === "github-copilot-cli" ? { normalizeUpdate: copilotUpdates() } : {}),
    classifyError(error, context) {
      if (error instanceof OpensteerError) return error;
      const text = isRecord(error) && typeof error.message === "string" ? error.message : "";
      if (needsLogin(error, !(id === "kiro" && context.operation === "prompt"))) {
        return new OpensteerError({
          code: "unauthorized",
          message: "Sign in to this agent in AI settings.",
        });
      }
      const lost = id === "github-copilot-cli" && isCopilotLostSessionError(error);
      return new OpensteerError({
        code: lost ? harnessSessionBrokenFailureCode : "harness_error",
        message: `${label} could not complete ${context.operation}${text ? `: ${text.slice(0, 400)}` : "."}`,
        retryable: lost,
      });
    },
    // Devin plan exits can put a bypass first among several allow_once choices.
    permissionDisposition: (request, context) =>
      context.accessMode === "full-access" &&
      !(id === "devin" && request.options.some((o) => o.id.trim() === "plan_bypass"))
        ? "allow"
        : "ask",
    permissionChoices: (request) =>
      request.options
        .filter((o) => id !== "devin" || o.id.trim() !== "plan_bypass")
        .filter(
          (o) =>
            !o.kind.endsWith("_always") ||
            (o.kind === "allow_always" &&
              (id !== "kiro" || !request.options.some((x) => x.kind === "allow_once"))),
        )
        .map((o) => ({
          hint:
            o.kind === "allow_once"
              ? "allow-once"
              : o.kind === "reject_once"
                ? "reject-once"
                : o.kind === "allow_always" && id !== "kiro" && /\bsession\b/iu.test(o.label)
                  ? "allow-for-run"
                  : "other",
          label:
            o.kind !== "allow_always"
              ? o.label
              : id === "kiro"
                ? "Always allow for this workspace"
                : // The agent keeps this answer, which its own words may leave out.
                  /\b(?:always|session)\b/iu.test(o.label)
                  ? o.label
                  : `Always: ${o.label}`,
          optionId: o.id,
        })),
    toolUpdates: (call) =>
      id === "kiro"
        ? kiroTasks(call)
        : id === "devin"
          ? devinTasks(call)
          : id === "fx"
            ? extractFxSubagentUpdate(call)
            : id === "github-copilot-cli"
              ? copilotTasks(call)
              : [],
  };
}
