export function scheduledExecutionId(run: string) {
  return `schedule:${run}`;
}

/** Why a step of an agent-started run may not go on: its starter's access changed since the start. */
export const workflowStarterRefusedMessage =
  "Stopped: the access of whoever started this workflow changed since it started, so its next step was refused. Ask the person to start it again.";
