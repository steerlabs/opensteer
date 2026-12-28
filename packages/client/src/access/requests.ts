import {
  commandAgentStatus,
  ToolErrorViewSchema,
  type CommandRequestPart,
  type Request,
} from "@opensteer/core";
import {
  AccessRefusalSchema,
  type AccessRefusal,
  AccessSetCommandSchema,
  accessTargetKey,
  accessChangeTarget,
  controlWarning,
  controlWords,
  actTool,
  toolLimitWords,
  type AccessTarget,
  type AccessView,
} from "@opensteer/protocol";
import { AgentToolRelayResponseSchema } from "@opensteer/protocol/agent-tool-relay";
import {
  commandReviewRows,
  homeWords,
  outsideName,
  outsideProse,
  quotedName,
} from "@opensteer/protocol/command-review";
import { commandCardLines } from "../host/command-request.js";
import { appRow } from "./computer-use.js";
import { accessCopy as words } from "./copy.js";
import { accessDestination } from "./destinations.js";
import { pluginSourceTarget } from "./plugins.js";

const goal = AccessSetCommandSchema.omit({ idempotencyKey: true });

/**
 * The short card can only promise one decision, in the Home's one question, with what else that
 * changes under it. A wider edit, or one with a value left to show, needs full command review.
 */
export function accessProposal(part: CommandRequestPart) {
  if (
    part.type !== "access.set" ||
    part.secretPaths.length ||
    part.governs.kind !== "access" ||
    !part.sentence?.startsWith("Let ") ||
    commandReviewRows(part.command, [], part.words?.paths).length
  )
    return null;
  const parsed = goal.safeParse(part.command);
  if (!parsed.success) return null;
  const { change } = parsed.data;
  if (
    change.kind === "device" ||
    change.kind === "apps" ||
    change.rule !== "allow" ||
    (change.kind === "plugin" && change.tools !== undefined) ||
    (change.kind === "files" && (change.folders !== undefined || change.runTasks !== undefined))
  )
    return null;
  const target = accessChangeTarget(change);
  return part.governs.id !== null && part.governs.id !== accessTargetKey(target)
    ? null
    : parsed.data;
}

function subject(view: AccessView, target: AccessTarget) {
  if (target.kind === "plugin") {
    const { source } = target;
    const plugin = view.plugins.find((p) => p.pluginId === target.pluginId);
    const item = plugin?.sources.find(
      (s) => accessTargetKey(pluginSourceTarget(plugin, s)) === accessTargetKey(target),
    );
    // One with accounts or computers has rows for these alone: it is off where all of them are.
    if (!plugin || (!item && source.kind !== "plugin")) return null;
    const on = plugin.sources.filter(({ device }) => device !== "none");
    const off = on.length > 0 && on.every(({ decision }) => decision === "refuse");
    const name = outsideName(plugin.name);
    return {
      decision: item ? item.decision : off ? "refuse" : undefined,
      what: item && source.kind !== "plugin" ? words.at(name, outsideName(item.name)) : name,
      label: name,
      device:
        source.kind === "device" ? view.devices.find((d) => d.deviceId === source.deviceId) : null,
    };
  }
  const device = view.devices.find((d) => d.deviceId === target.deviceId);
  if (!device) return null;
  const name = outsideName(device.name);
  const [label, thing] =
    target.kind === "device"
      ? [name, name]
      : target.kind === "files"
        ? [words.filesTitle, words.filesRequest]
        : target.kind === "apps"
          ? [words.computerUse, words.computerUse]
          : target.kind === "app"
            ? [words.computerUse, outsideName(target.app.displayName)]
            : [words.features[target.kind], words.features[target.kind]];
  return {
    device,
    decision: device.features.find(({ kind }) => kind === target.kind)?.decision,
    label,
    what: target.kind === "device" ? name : words.at(thing, name),
  };
}

export type AccessRequest = Pick<Request, "status" | "command"> &
  Partial<Pick<Request, "response" | "cancellationReason" | "agentOperation">>;

/**
 * The setting that leaves nothing to ask about here any more, as it is now: what closed a question
 * the person answered in Settings. Null where none does.
 */
function refusedNow(
  { decision, device }: NonNullable<ReturnType<typeof subject>>,
  target: AccessTarget,
  what: string,
) {
  if (device?.access === "none") return words.nowSet(outsideName(device.name), words.preset.none);
  if (target.kind === "files") {
    const rule = device?.files?.rule;
    return rule === "refuse" || rule === "selected"
      ? words.nowSet(what, words.files[rule][0], true)
      : null;
  }
  if (target.kind === "app") {
    if (!device?.apps || appRow(device, target.app).decision !== "refuse") return null;
    const { rule } = device.apps;
    return rule === "refuse" || rule === "selected"
      ? words.nowSet(words.at(words.computerUse, outsideName(device.name)), words.apps[rule][0])
      : words.nowSet(what, words.rule.refuse);
  }
  return decision === "refuse" ? words.nowSet(what, words.rule.refuse) : null;
}

/** What Not now means for whoever asked, as the Home holds it to it. */
function declinedWords({ fromCall, proposer }: CommandRequestPart) {
  if (proposer.kind === "run") return words.declined;
  return fromCall ? words.declinedAgent : words.declinedForDay;
}

function accessResult(
  request: AccessRequest,
  part: CommandRequestPart,
  status: ReturnType<typeof commandAgentStatus>,
  allowed: string,
  refused: string | null,
) {
  switch (status) {
    case "approved-done":
    case "done-by-person":
      return allowed;
    case "approved-failed":
      return words.saveFailed;
    case "approved-unknown":
    case "person-says-done":
      return words.saveUnknown;
    case "approved-running":
      return words.saving;
    case "declined":
      return declinedWords(part);
    case "closed":
      if (refused) return refused;
      return request.cancellationReason === "plugin-expired" || request.agentOperation?.expired
        ? words.expired
        : request.status === "withdrawn"
          ? words.withdrawn
          : words.cancelled;
    case "pending":
      return null;
  }
}

/**
 * The short card, wherever the Home's part has one. `view` names the thing in what it came to, and
 * may not have it: it can be gone or new since, or could not be read.
 */
export function accessRequestView(request: AccessRequest, view: AccessView | null) {
  const part = request.command;
  if (!part) return null;
  const proposal = accessProposal(part);
  if (!proposal) return null;
  const target = accessChangeTarget(proposal.change);
  const info = view && subject(view, target);
  const others = (part.alsoCovers ?? []).map(homeWords);
  const status = commandAgentStatus(
    request.status === "pending" && part.outcome ? { ...request, status: "fulfilled" } : request,
  );
  const files = info !== null && target.kind === "files";
  const what = !info
    ? words.unnamed
    : files
      ? info.what[0]!.toUpperCase() + info.what.slice(1)
      : info.what;
  const refused =
    info && status === "closed" && request.cancellationReason === "authority-revoked"
      ? refusedNow(info, target, what)
      : null;
  const allowed = words.nowSet(what, words.rule.allow, files);
  const result = accessResult(request, part, status, allowed, refused);
  const pending = status === "pending";
  const lines = (part.words?.lines ?? []).map(homeWords);
  // Older Homes sent the same question without the line about control.
  const scope =
    proposal.change.kind === "screen"
      ? (proposal.change.tools ??
        info?.device?.features.find((feature) => feature.kind === "screen")?.tools)
      : undefined;
  // A named limit in an older question can differ from the device's current setting.
  const selected =
    target.kind === "screen"
      ? part.sentence?.split(`, with ${toolLimitWords.selected}`).at(-1)
      : undefined;
  const limited =
    part.sentence?.endsWith(controlWords.readOnly) ||
    part.sentence?.endsWith(`, with ${toolLimitWords.none}`) ||
    (selected?.startsWith("“") && !selected.includes(quotedName(actTool.name)));
  const warning = pending && !limited && controlWarning(target, scope ? [scope] : []);
  if (warning && !lines.includes(warning)) lines.unshift(warning);
  return {
    target,
    destination: accessDestination(target),
    title: `${homeWords(part.sentence!)}?`,
    why: part.agentReason ? outsideProse(part.agentReason) : null,
    /** What else would change, as the Home wrote it. */
    lines: commandCardLines({ lines }),
    alsoCovers: others,
    note: words.requestNote(others),
    approve: pending ? words.always : null,
    decline: pending ? words.notNow : null,
    result,
    link:
      info &&
      (status === "approved-done" ||
        status === "done-by-person" ||
        status === "approved-failed" ||
        status === "approved-unknown" ||
        refused)
        ? words.seeSetting
        : null,
  };
}

export function accessRefusalView(
  view: AccessView,
  target: AccessTarget,
  reason: Omit<AccessRefusal, "target"> = { because: "rule" },
) {
  const info = subject(view, target);
  if (!info) return null;
  const { device, what, label } = info;
  const { tool, because } = reason;
  if (device?.access === "none" || target.kind === "device") {
    if (!device) return null;
    const name = outsideName(device.name);
    return {
      line: words.refused(name, "none"),
      label: words.open(name),
      destination: accessDestination({ kind: "device", deviceId: device.deviceId }),
    };
  }
  if (because === "tools" && !tool) return null;
  const line =
    because === "tools"
      ? words.toolRefused(what, outsideName(tool!))
      : reason.folder && device?.files
        ? words.folderRefused(
            device.files.folders.map((f) => f.path),
            device.name,
          )
        : target.kind === "app" && device?.apps?.rule === "selected"
          ? words.outsideSelection(target.app.displayName, device.name)
          : target.kind === "app" && device?.apps?.rule === "refuse"
            ? words.refused(words.at(words.computerUse, device.name), "refuse")
            : words.refused(what, "refuse");
  return { line, label: words.open(label), destination: accessDestination(target) };
}

export type AccessRequestView = NonNullable<ReturnType<typeof accessRequestView>>;

/** The tool output envelope is optional on transcript cards. Never guess from the message. */
export function toolAccessRefusal(tool: {
  state: string;
  output: { text: string } | undefined;
}): AccessRefusal | null {
  if (tool.state !== "failed" || !tool.output) return null;
  try {
    const envelope: unknown = JSON.parse(tool.output.text);
    if (!envelope || typeof envelope !== "object") return null;
    // The native harness stores the complete MCP reply. Other harnesses
    // record just the structured result. Never interpret the display text.
    const result =
      "error" in envelope
        ? envelope
        : AgentToolRelayResponseSchema.safeParse(envelope).data?.structuredContent;
    const error = ToolErrorViewSchema.safeParse(result?.error);
    return error.success ? (AccessRefusalSchema.safeParse(error.data.access).data ?? null) : null;
  } catch {
    return null;
  }
}
