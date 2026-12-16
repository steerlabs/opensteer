import type { AccessReason, CommandRequestPart, Request } from "@opensteer/core";
import {
  AccessSetCommandSchema,
  accessTargetKey,
  accessChangeTarget,
  type AccessTarget,
  type AccessView,
} from "@opensteer/protocol";
import { outsideName, outsideProse } from "@opensteer/protocol/command-review";
import { accessCopy as words } from "./copy.js";
import { accessDestination } from "./destinations.js";
import { pluginSourceTarget } from "./plugins.js";

const goal = AccessSetCommandSchema.omit({ idempotencyKey: true });

/** The short card can only promise one decision. A wider edit needs full command review. */
export function accessProposal(part: CommandRequestPart) {
  if (part.type !== "access.set" || part.secretPaths.length || part.governs.kind !== "access")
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
    const plugin = view.plugins.find((p) => p.pluginId === target.pluginId);
    const item = plugin?.sources.find(
      (s) => accessTargetKey(pluginSourceTarget(plugin, s)) === accessTargetKey(target),
    );
    if (!plugin || !item) return null;
    const source = target.source;
    const name = outsideName(plugin.name);
    return {
      what: source.kind === "plugin" ? name : words.at(name, outsideName(item.name)),
      label: name,
      agents: item.agents,
      device:
        source.kind === "device" ? view.devices.find((d) => d.deviceId === source.deviceId) : null,
    };
  }
  const device = view.devices.find((d) => d.deviceId === target.deviceId);
  if (!device) return null;
  const name = outsideName(device.name);
  const label =
    target.kind === "device"
      ? name
      : target.kind === "files"
        ? words.filesTitle
        : words.computerUse;
  const thing =
    target.kind === "app"
      ? outsideName(target.app.displayName)
      : target.kind === "screen"
        ? words.screenRequest
        : target.kind === "files"
          ? words.filesRequest
          : label;
  return {
    device,
    agents: device.agents,
    label,
    what: target.kind === "device" ? name : words.at(thing, name),
  };
}

export function accessRequestView(
  request: Pick<Request, "status" | "originatingConnectionId"> & {
    command?: (CommandRequestPart & { alsoCovers?: readonly string[] }) | undefined;
  },
  view: AccessView,
) {
  const part = request.command;
  if (!part) return null;
  const proposal = accessProposal(part);
  if (!proposal) return null;
  const target = accessChangeTarget(proposal.change);
  const info = subject(view, target);
  if (!info) return null;
  const { proposer } = part;
  const connection = proposer.connectionId ?? request.originatingConnectionId;
  const who =
    proposer.kind === "connection"
      ? outsideName(proposer.name)
      : proposer.connectionName
        ? outsideName(proposer.connectionName)
        : words.thisTask;
  const others = part.alsoCovers?.map((name) => outsideName(name)) ?? [
    ...(connection || proposer.kind === "connection" ? [words.yourTasks] : []),
    ...info.agents
      .filter((a) => a.connectionId !== connection && (target.kind === "plugin" || a.everything))
      .map((a) => outsideName(a.name)),
  ];
  const pending = request.status === "pending" && !part.outcome;
  return {
    target,
    destination: accessDestination(target),
    title: words.requestTitle(who, info.what),
    why: part.agentReason ? outsideProse(part.agentReason) : null,
    alsoCovers: others,
    note: words.requestNote(others),
    approve: pending ? words.always : null,
    decline: pending ? words.notNow : null,
    result: request.status === "declined" ? words.declined : null,
  };
}

export function accessRefusalView(
  view: AccessView,
  target: AccessTarget,
  reason: {
    because: AccessReason;
    agent?: { name: string; connectionId: string };
    tool?: string;
    folder?: boolean;
  } = { because: "rule" },
) {
  const info = subject(view, target);
  if (!info) return null;
  const { device, what, label } = info;
  const { agent, tool, because } = reason;
  if (because === "not-given" || because === "agent-tools") {
    if (!agent || (because === "agent-tools" && !tool)) return null;
    const name = outsideName(agent.name);
    return {
      line:
        because === "not-given"
          ? words.agentRefused(name, what)
          : words.toolRefused(label, outsideName(tool!), name),
      label: words.open(name),
      destination: { page: "agent", connectionId: agent.connectionId } as const,
    };
  }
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
