import {
  readMcpServerCommand,
  startMcpServerSignInCommand,
  type HarnessMcpServer,
  type HarnessProcessLaunch,
} from "@opensteer/harness";
import { z } from "zod";

const doctorSchema = z.object({
  servers: z.array(
    z.object({
      checks: z.array(
        z.object({ detail: z.string().nullish(), label: z.string(), passed: z.boolean() }),
      ),
      healthy: z.boolean(),
      name: z.string(),
    }),
  ),
});

/**
 * Grok's doctor starts every server a session would. Grok can't leave one out of a single session:
 * only its own configuration, which the person's terminal shares, turns one off.
 */
export async function listGrokMcpServers(
  launch: HarnessProcessLaunch,
  signal: AbortSignal,
): Promise<readonly HarnessMcpServer[]> {
  const { servers } = await readMcpServerCommand(
    { ...launch, args: ["mcp", "doctor", "--json"] },
    doctorSchema,
    signal,
  );
  return servers.map(({ checks, healthy, name }) => {
    const names = { fixed: true as const, name, title: name };
    if (healthy) return { ...names, status: "on" };
    const trouble = checks.find(({ passed }) => !passed);
    if (trouble?.label === "needs sign-in") return { ...names, status: "sign-in" };
    return {
      ...names,
      detail: trouble?.detail || trouble?.label || "It didn't start",
      status: "failed",
    };
  });
}

export const signInToGrokMcpServer = (
  launch: HarnessProcessLaunch,
  name: string,
  signal: AbortSignal,
) => startMcpServerSignInCommand({ ...launch, args: ["mcp", "login", name] }, name, signal);
