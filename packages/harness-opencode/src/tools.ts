import { imageGenerationToolName, type ToolIdentity } from "@opensteer/core";
import { opensteerToolIdentity } from "@opensteer/harness";
import { opencodeAgentToolsServer } from "./configuration.js";
import type { PermissionRequest } from "./protocol.js";

const namespacedOpensteerPattern = new RegExp(
  `^${opencodeAgentToolsServer}-[0-9a-f]{16}_(.+)$`,
  "u",
);

export function opencodeToolIdentity(name: string): ToolIdentity {
  const namespaced = namespacedOpensteerPattern.exec(name);
  if (namespaced?.[1]) {
    return opensteerToolIdentity(opencodeAgentToolsServer, namespaced[1]);
  }
  const prefix = `${opencodeAgentToolsServer}_`;
  if (name.startsWith(prefix) && name.length > prefix.length) {
    return opensteerToolIdentity(opencodeAgentToolsServer, name.slice(prefix.length));
  }
  const native =
    name === "shell"
      ? "bash"
      : name === "subagent"
        ? "task"
        : name === "experimental_image_generate"
          ? imageGenerationToolName
          : name;
  return { name: native, namespace: "opencode" };
}

export function opencodeToolInput(
  name: string,
  input: Record<string, unknown>,
): Record<string, unknown> {
  if (name === "subagent") {
    const { agent, sessionID, ...rest } = input;
    return {
      ...rest,
      ...(agent === undefined ? {} : { subagent_type: agent }),
      ...(sessionID === undefined ? {} : { task_id: sessionID }),
    };
  }
  if (name === "edit" || name === "write") {
    const { path, ...rest } = input;
    return typeof path === "string" ? { ...rest, filePath: path } : input;
  }
  return input;
}

export function opencodeApprovalDescriptor(
  request: PermissionRequest,
  input?: Record<string, unknown>,
): { detail: string; risk: "high" | "medium"; title: string } {
  const resource = request.resources.join("\n");
  const metadata = request.metadata;
  if (request.action === "shell")
    return {
      title: "Run a command",
      risk: "high",
      detail: typeof input?.command === "string" ? input.command : resource,
    };
  if (request.action === "edit" || request.action === "write") {
    const file = metadata?.filepath ?? input?.filePath ?? input?.path;
    return {
      title: "Change a file",
      risk: "medium",
      detail: [typeof file === "string" ? file : resource, metadata?.diff]
        .filter((value) => typeof value === "string" && value)
        .join("\n\n"),
    };
  }
  return {
    title: `Allow ${request.action}`,
    risk: "medium",
    detail: request.message && typeof request.message === "string" ? request.message : resource,
  };
}
