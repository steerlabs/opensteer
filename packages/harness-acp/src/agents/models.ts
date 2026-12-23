import {
  canonicalModelReference,
  ModelIdSchema,
  ModelProviderIdSchema,
  OpensteerError,
} from "@opensteer/core";
import type { HarnessModelDescriptor, HarnessSessionContext } from "@opensteer/harness";
import type { KiroSession } from "./kiro.js";
import type { AcpProtocolClient } from "../protocol.js";
import type { AcpSessionSnapshot, AcpSessionConfigOption } from "../types.js";

export type AgentIntegration =
  "generic" | "github-copilot-cli" | "kiro" | "fx" | "devin" | "factory-droid" | "kimi-code";
type Option = HarnessModelDescriptor["options"][number];
const isModel = (option: AcpSessionConfigOption) =>
  option.category === "model" || option.id === "model";
const isEffort = (option: AcpSessionConfigOption) =>
  option.category === "thought_level" ||
  /^(effortLevel|effort|reasoning[_-]?effort)$/iu.test(option.id);
const isSpeed = (option: AcpSessionConfigOption) =>
  option.category === "speed" || /^speed$/iu.test(option.id);
const isMode = (option: AcpSessionConfigOption) =>
  option.category === "mode" || option.id === "mode";
const isCopilotAccess = (option: AcpSessionConfigOption) => /^allow[_-]?all$/iu.test(option.id);

// The same settings must stay out of both discovery and saved model overrides.
function managedByDriver(agent: AgentIntegration, option: AcpSessionConfigOption) {
  return (
    isModel(option) ||
    (agent === "github-copilot-cli" && isCopilotAccess(option)) ||
    (agent === "kiro" && option.id === "autopilot") ||
    (agent === "fx" && (isMode(option) || option.id === "provider"))
  );
}
const validValue = (value: string) => value.trim().length > 0 && value.length <= 255;
function optionKey(o: AcpSessionConfigOption) {
  if (isEffort(o)) return "effort";
  if (isSpeed(o)) return "speed";
  if (isMode(o)) return "agent-mode";
  return (
    "acp-" +
    o.id
      .replace(/([a-z])([A-Z])/gu, "$1-$2")
      .toLowerCase()
      .replace(/[^a-z0-9]+/gu, "-")
      .replace(/^-|-$/gu, "")
  );
}

function optionDescriptor(o: AcpSessionConfigOption): Option | undefined {
  const id = optionKey(o);
  if (!ModelProviderIdSchema.safeParse(id).success) return undefined;
  const label = (o.name.trim() || o.id).slice(0, 120);
  if (o.type === "boolean")
    return { id, label, type: "toggle", defaultValue: o.currentValue === true };
  const entries = new Map(
    o.options?.filter((x) => validValue(x.value)).map((x) => [x.value, x.label]),
  );
  if (!entries.size || entries.size > 32) return undefined;
  return {
    id,
    label,
    type: "select",
    values: Array.from(entries, ([value, name]) => ({
      value,
      label: (name.trim() || value).slice(0, 120),
    })),
    ...(typeof o.currentValue === "string" && entries.has(o.currentValue)
      ? { defaultValue: o.currentValue }
      : {}),
  };
}

function optionsFor(snapshot: AcpSessionSnapshot, agent: AgentIntegration) {
  const options = new Map<string, Option>();
  const settings = [...snapshot.configOptions];
  if (snapshot.modes && !settings.some(isMode))
    settings.push({
      id: "mode",
      name: "Agent mode",
      type: "select",
      currentValue: snapshot.modes.currentModeId,
      options: snapshot.modes.availableModes.map((mode) => ({ value: mode.id, label: mode.name })),
    });
  for (const o of settings) {
    if (managedByDriver(agent, o)) continue;
    const descriptor = optionDescriptor(o);
    if (descriptor && !options.has(descriptor.id)) options.set(descriptor.id, descriptor);
  }
  return [...options.values()].slice(0, 16);
}

export function discoverModels(
  snapshot: AcpSessionSnapshot,
  id: string,
  custom: readonly string[] = [],
  integration: AgentIntegration = "generic",
): HarnessModelDescriptor[] {
  const model = snapshot.configOptions.find(isModel);
  const current = model?.currentValue ?? snapshot.legacyModels?.currentModelId;
  const choices = new Map<string, string>();
  for (const entry of model?.options ?? [])
    if (validValue(entry.value)) choices.set(entry.value, entry.label);
  for (const entry of snapshot.legacyModels?.availableModels ?? [])
    if (validValue(entry.modelId) && !choices.has(entry.modelId))
      choices.set(entry.modelId, entry.name);
  if (typeof current === "string" && validValue(current) && !choices.has(current))
    choices.set(current, current);
  if (!choices.size) choices.set("default", "Agent default");
  for (const extra of custom)
    if (validValue(extra) && !choices.has(extra)) choices.set(extra, extra);
  const options = optionsFor(snapshot, integration);
  const provider =
    integration === "fx"
      ? snapshot.configOptions.find((o) => o.id === "provider")?.currentValue
      : undefined;
  const backend = typeof provider === "string" ? provider : undefined;
  const selected =
    typeof current === "string" && choices.has(current) ? current : choices.keys().next().value;
  // Use the same model identity as Pi and compatible endpoints. The native
  // spelling goes back to the CLI. fx backends remain distinct routes.
  const models = new Map<string, HarnessModelDescriptor>();
  for (const [value, label] of choices) {
    const reference = backend
      ? { modelId: `${backend}/${value}`, providerId: id }
      : canonicalModelReference(value, id);
    const modelId = ModelIdSchema.safeParse(reference.modelId);
    const providerId = ModelProviderIdSchema.safeParse(reference.providerId);
    if (!modelId.success || !providerId.success) continue;
    const key = JSON.stringify([providerId.data, modelId.data]);
    if (models.has(key) && value !== selected) continue;
    const name = label.trim() || value.trim();
    models.set(key, {
      modelId: modelId.data,
      providerId: providerId.data,
      nativeModelId: value,
      displayName: (backend ? `${backend} · ${name}` : name).slice(0, 120),
      isDefault: value === selected,
      options,
    });
    if (models.size >= 8192) break;
  }
  const result = [...models.values()];
  if (result[0] && !result.some((m) => m.isDefault)) result[0] = { ...result[0], isDefault: true };
  return result;
}

export async function configureAgent(
  agent: AgentIntegration,
  client: AcpProtocolClient,
  snapshot: AcpSessionSnapshot,
  context: HarnessSessionContext,
  signal: AbortSignal,
  kiro?: KiroSession,
  onWarning?: (message: string) => void,
) {
  const { sessionId } = snapshot;
  const selection = context.modelSelection;
  const model = selection.nativeModelId ?? selection.modelId;
  let options = snapshot.configOptions;
  const write = async (option: AcpSessionConfigOption, value: string | boolean, force = false) => {
    if (!force && option.currentValue === value) return;
    const next = await client.setConfigOption(
      sessionId,
      { id: option.id, type: option.type, value },
      signal,
    );
    if (next.length) options = next;
    return next;
  };
  // Kiro's agent and fx's backend can change all subsequent choices. Apply
  // them before the model, then re-read the options returned by the agent.
  if (agent === "fx") {
    const provider = options.find((o) => o.id === "provider");
    if (
      provider &&
      selection.nativeModelId &&
      selection.modelId.endsWith("/" + selection.nativeModelId)
    ) {
      const backend = selection.modelId.slice(0, -selection.nativeModelId.length - 1);
      if (backend) await write(provider, backend);
    }
    const mode = options.find(isMode);
    const wanted = context.accessMode === "approval-required" ? "ask" : context.accessMode;
    const available =
      mode?.options?.map((o) => o.value) ?? snapshot.modes?.availableModes.map((m) => m.id) ?? [];
    const actual = [wanted, ...(wanted === "auto" ? ["code"] : [])].find((v) =>
      available.includes(v),
    );
    if (!actual)
      throw new OpensteerError({
        code: "harness_error",
        message: `This version of fx does not offer ${wanted} mode.`,
      });
    if (mode) await write(mode, actual, true);
    else await client.setMode(sessionId, actual, signal);
  } else {
    const saved = selection.options["agent-mode"];
    const mode = options.find((o) => isMode(o) && !managedByDriver(agent, o));
    const selected =
      typeof saved === "string" &&
      (mode?.options?.some((o) => o.value === saved) ??
        snapshot.modes?.availableModes.some((m) => m.id === saved))
        ? saved
        : undefined;
    const activeMode = selected ?? mode?.currentValue ?? snapshot.modes?.currentModeId;
    if (
      context.accessMode !== "full-access" &&
      typeof activeMode === "string" &&
      /^(?:fullaccess|allowall|yolo|bypasspermissions|autopilot|dangerouslyskippermissions|autoapprove|dontask)$/iu.test(
        activeMode.replace(/[-_ ]/gu, ""),
      )
    )
      throw new OpensteerError({
        code: "harness_error",
        message: "The selected agent mode requires full access.",
      });
    if (typeof selected === "string") {
      if (mode) await write(mode, selected);
      else if (snapshot.modes && selected !== snapshot.modes.currentModeId)
        await client.setMode(sessionId, selected, signal);
    }
  }
  if (agent === "kiro") {
    const option = options.find((o) => o.id === "autopilot");
    const auto = context.accessMode === "full-access";
    await write(
      option ?? { id: "autopilot", name: "Autopilot", type: "select", currentValue: "" },
      option?.type === "boolean" ? auto : auto ? "on" : "off",
      true,
    );
  }
  const modelOption = options.find(isModel);
  const copilot = agent === "github-copilot-cli";
  if (modelOption) await write(modelOption, model, copilot || agent === "kiro");
  else if (agent === "kiro" && model !== "default")
    await write({ id: "model", name: "Model", type: "select", currentValue: "" }, model, true);
  else if (model !== "default" && (copilot || model !== snapshot.legacyModels?.currentModelId))
    await client.setModel(sessionId, model, undefined, signal);
  let kiroEffortTimedOut = false;
  if (kiro && typeof selection.options.effort === "string") {
    options = await kiro.forModel(model, options, signal);
    kiroEffortTimedOut = kiro.effortTimedOut;
  }
  // A model or setting change may invalidate options from discovery. Resolve
  // each explicit choice against the most recent response, including after a
  // previous write in this loop, so the UI never confirms an ignored choice.
  for (const [id, value] of Object.entries(selection.options)) {
    if (id === "agent-mode" || value === undefined) continue;
    if (options.some((option) => managedByDriver(agent, option) && optionKey(option) === id)) {
      throw new OpensteerError({
        code: "bad_request",
        message:
          "The saved " + id + " setting is controlled by thread access. Remove the override.",
      });
    }
    const entry = options.find(
      (o) => !managedByDriver(agent, o) && !isMode(o) && optionKey(o) === id,
    );
    // Kiro advertises effort options asynchronously after model switch; a 2s
    // timeout is a soft warning rather than killing an otherwise healthy session.
    if (agent === "kiro" && id === "effort" && kiroEffortTimedOut && !entry) {
      onWarning?.(
        `Kiro did not advertise reasoning effort options for model ${model} within 2s; continuing with Kiro default.`,
      );
      continue;
    }
    // fx's CLI catalog includes "auto" effort and "standard" speed defaults
    // even when an ACP session only enumerates concrete overrides.
    if (agent === "fx" && id === "effort" && value === "auto") {
      if (entry?.options?.some((o) => o.value === "auto")) await write(entry, "auto");
      continue;
    }
    if (agent === "fx" && id === "speed" && value === "standard") {
      if (entry?.options?.some((o) => o.value === "standard")) await write(entry, "standard");
      continue;
    }
    if (
      !entry ||
      !(
        (typeof value === "boolean" && entry.type === "boolean") ||
        (typeof value === "string" && entry.options?.some((o) => o.value === value))
      )
    ) {
      onWarning?.(
        "The agent no longer offers the saved " + id + " setting. Using the agent default.",
      );
      continue;
    }
    if (agent === "kiro" && isEffort(entry)) {
      try {
        await write(entry, value);
      } catch (error) {
        if (signal.aborted) throw error;
        onWarning?.(
          `Kiro rejected reasoning effort ${String(value)}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      continue;
    }
    await write(entry, value, copilot && isEffort(entry));
  }
  // A model or mode change can reset permissions. Set access last, including
  // when resuming a previously unrestricted session.
  if (copilot) {
    const access = options.find(isCopilotAccess) ?? snapshot.configOptions.find(isCopilotAccess);
    if (access) {
      const full = context.accessMode === "full-access";
      const desired = access.type === "boolean" ? full : full ? "on" : "off";
      if (typeof desired === "string" && !access.options?.some((o) => o.value === desired))
        throw new OpensteerError({
          code: "harness_error",
          message: "This version of Copilot cannot apply the selected access mode.",
        });
      const applied = (await write(access, desired, true))?.find(isCopilotAccess);
      if (applied && applied.currentValue !== desired)
        throw new OpensteerError({
          code: "harness_error",
          message: "Copilot did not apply the selected access mode.",
        });
    }
  }
  if (agent === "fx" && selection.options.effort === undefined) {
    const effort = options.find(isEffort);
    if (effort?.options?.some((o) => o.value === "auto")) await write(effort, "auto");
    else if (effort?.options?.some((o) => o.value === "medium")) await write(effort, "medium");
  }
  if (agent === "fx" && selection.options.speed === undefined) {
    const speed = options.find(isSpeed);
    if (speed?.options?.some((o) => o.value === "standard")) await write(speed, "standard");
  }
}
