import {
  readMcpServerCommand,
  startMcpServerSignInCommand,
  type HarnessMcpServer,
  type HarnessProcessLaunch,
} from "@opensteer/harness";
import { z } from "zod";

const listSchema = z.object({
  servers: z.array(
    z.object({ auth: z.string().nullish(), enabled: z.boolean(), name: z.string() }),
  ),
});

/**
 * Muse Code names its servers without starting them, so one that would fail reads as on. It
 * refuses to run with a setting that changes one of the person's servers, so none has a switch.
 */
export async function listMuseMcpServers(
  launch: HarnessProcessLaunch,
  signal: AbortSignal,
): Promise<readonly HarnessMcpServer[]> {
  const { servers } = await readMcpServerCommand(
    { ...launch, args: [...launch.args, "mcp", "list", "--user", "--json"] },
    listSchema,
    signal,
  );
  return servers
    .filter(({ enabled }) => enabled)
    .map(({ auth, name }) => ({
      fixed: true,
      name,
      status: auth === "logged-out" ? "sign-in" : "on",
      title: name,
    }));
}

export const signInToMuseMcpServer = (
  launch: HarnessProcessLaunch,
  name: string,
  signal: AbortSignal,
) =>
  startMcpServerSignInCommand(
    { ...launch, args: [...launch.args, "mcp", "login", name] },
    name,
    signal,
  );
