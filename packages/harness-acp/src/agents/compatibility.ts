import { fxSteering } from "../session-capabilities.js";
import { kimiOutcome } from "./kimi.js";
import { devinUpdates, devinTasks, droidForm } from "./registry-extensions.js";
import { OpensteerError, harnessSessionBrokenFailureCode } from "@opensteer/core";
import { isRecord } from "@opensteer/shared/isRecord";
import type {
  AcpNativeHooks,
  AcpProtocolVersion,
  AcpNormalizedUpdate,
  AcpToolCall,
  AcpSessionPolicy,
} from "../types.js";
import { clientInfo, clientCapabilities, initializeDeadlineMs, needsLogin } from "./probe.js";
import { copilotMetadata, copilotUpdates } from "./copilot.js";
import { kiroTasks, type KiroSession } from "./kiro.js";
import { configureAgent, type AgentIntegration } from "./models.js";

export function agentPolicy(
  id: AgentIntegration,
  version: AcpProtocolVersion = 1,
  kiro?: KiroSession,
): AcpSessionPolicy {
  return {
    protocolVersion: version,
    clientInfo,
    clientCapabilities:
      id === "github-copilot-cli"
        ? { ...clientCapabilities, metadata: copilotMetadata }
        : clientCapabilities,
    initializeDeadlineMs,
    eagerAuthentication: false,
    resume: "discover",
    cancel: { behavior: id === "fx" ? "wait-for-prompt" : "cancel-and-kill" },
    model: { type: "discovered", configure: (...args) => configureAgent(id, ...args, kiro) },
  };
}

function tasks(agent: string, call: AcpToolCall): AcpNormalizedUpdate[] {
  const raw = call.rawInput;
  if (!isRecord(raw)) return [];
  const input = agent === "fx" && isRecord(raw.request) ? raw.request : raw;
  const prompt =
    agent === "fx" && input.action === "run"
      ? input.task
      : agent === "github-copilot-cli" && typeof input.agent_type === "string"
        ? input.prompt
        : undefined;
  if (typeof prompt !== "string") return [];
  const output = isRecord(call.rawOutput) ? call.rawOutput.content : call.rawOutput;
  const title = input.description ?? input.agent_type;
  return [
    {
      kind: "subagent",
      key: call.id,
      originCallId: call.id,
      prompt,
      state:
        call.status === "failed"
          ? "failed"
          : call.status === "completed" && input.mode !== "background"
            ? "completed"
            : "started",
      ...(typeof title === "string" ? { title } : {}),
      ...(typeof input.model === "string" ? { model: input.model } : {}),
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
      ? { steerPromptMetadata: (info) => (fxSteering(info) ? { fx: { steer: true } } : undefined) }
      : {}),
    ...(id === "devin" ? { normalizeUpdate: devinUpdates } : {}),
    ...(id === "kimi-code" ? { watchPromptOutcome: kimiOutcome } : {}),
    ...(id === "factory-droid" ? { extractElicitationForm: droidForm } : {}),
    ...(id === "github-copilot-cli" ? { normalizeUpdate: copilotUpdates() } : {}),
    classifyError(error, context) {
      if (error instanceof OpensteerError) return error;
      const text = isRecord(error) && typeof error.message === "string" ? error.message : "";
      if (needsLogin(error, !(id === "kiro" && context.operation === "prompt")))
        return new OpensteerError({
          code: "harness_error",
          message: "Sign in to this agent in AI settings.",
        });
      const lost =
        id === "github-copilot-cli" &&
        /session event delivery failed: session not found|session lock unavailable during is_session_generation_current/iu.test(
          text,
        );
      return new OpensteerError({
        code: lost ? harnessSessionBrokenFailureCode : "harness_error",
        message: `${label} could not complete ${context.operation}${text ? ": " + text.slice(0, 400) : "."}`,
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
            (o.kind === "allow_always" && !request.options.some((x) => x.kind === "allow_once")),
        )
        .map((o) => ({
          optionId: o.id,
          label: o.kind === "allow_always" ? "Always allow for this agent" : o.label,
          hint:
            o.kind === "allow_once"
              ? "allow-once"
              : o.kind === "reject_once"
                ? "reject-once"
                : "other",
        })),
    toolUpdates: (call) =>
      id === "kiro" ? kiroTasks(call) : id === "devin" ? devinTasks(call) : tasks(id, call),
  };
}
