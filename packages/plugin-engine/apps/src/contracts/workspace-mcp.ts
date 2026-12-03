export const workspaceMcpServers: Readonly<Record<string, string>> = {
  "calendarmcp.googleapis.com": "Google Calendar",
  "chatmcp.googleapis.com": "Google Chat",
  "docsmcp.googleapis.com": "Google Docs",
  "drivemcp.googleapis.com": "Google Drive",
  "gmailmcp.googleapis.com": "Gmail",
  "people.googleapis.com": "Google Contacts",
  "sheetsmcp.googleapis.com": "Google Sheets",
  "slidesmcp.googleapis.com": "Google Slides",
  "tasksmcp.googleapis.com": "Google Tasks",
  "workspacemcp.googleapis.com": "Google Workspace",
};

export type WorkspaceMcpStop = "UserDeniedAction" | "AdminPolicyBlock";

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Read Google Workspace's policy or denial reason from an MCP tool-error result. */
export function workspaceMcpStopReason(result: unknown): WorkspaceMcpStop | undefined {
  const value = record(result);
  if (value?.isError !== true) return undefined;
  const error = record(record(value._meta)?.["google.com/error"]);
  if (Array.isArray(error?.details)) {
    for (const item of error.details) {
      const detail = record(item);
      if (detail?.reason === "UserDeniedAction" || detail?.reason === "AdminPolicyBlock")
        return detail.reason;
    }
  }
  if (!Array.isArray(value.content)) return undefined;
  for (const item of value.content) {
    const block = record(item);
    if (block?.type !== "text" || typeof block.text !== "string") continue;
    const message = block.text.trim();
    if (message === "Action canceled. The user declined the confirmation request.")
      return "UserDeniedAction";
    if (
      message ===
      "Action could not be completed. Your administrator has blocked third-party agents from performing this action."
    )
      return "AdminPolicyBlock";
  }
  return undefined;
}

/** Return a non-retryable MCP error with instructions for the agent to stop the action. */
export function workspaceMcpStopResult(reason: WorkspaceMcpStop): {
  isError: true;
  content: { type: "text"; text: string }[];
  structuredContent?: never;
  _meta: {
    "opensteer/workspace-stop": { reason: WorkspaceMcpStop; retryable: false; next: string };
  };
} {
  const message =
    reason === "UserDeniedAction"
      ? "The user declined or dismissed the Google Workspace action."
      : "An administrator policy blocked the Google Workspace action.";
  const next =
    "Stop this action. Do not retry it through another tool, a REST endpoint, or browser automation without a fresh user request. Administrator policy still applies.";
  return {
    isError: true as const,
    content: [{ type: "text", text: `${reason}: ${message} ${next}` }],
    _meta: { "opensteer/workspace-stop": { reason, retryable: false, next } },
  };
}
