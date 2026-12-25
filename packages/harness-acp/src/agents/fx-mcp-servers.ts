import {
  readMcpServerCommand,
  startMcpServerSignInCommand,
  type HarnessMcpServer,
  type HarnessProcessLaunch,
} from "@opensteer/harness";
import { z } from "zod";

const listSchema = z.object({
  servers: z.array(z.object({ name: z.string(), source: z.string() })),
});
const serverSchema = z.object({ error: z.string().nullish(), status: z.string() });

/**
 * The servers of the person's fx profile, which every task gets whole (`fxSessionMetadata`): fx
 * takes no word on a single one, so none has a switch. Its list starts none; asking after one does.
 */
export async function listFxMcpServers(
  launch: HarnessProcessLaunch,
  signal: AbortSignal,
): Promise<readonly HarnessMcpServer[]> {
  const read = <Schema extends z.ZodType>(args: readonly string[], schema: Schema) =>
    readMcpServerCommand({ ...launch, args: ["mcp", ...args, "--json"] }, schema, signal);
  const { servers } = await read(["list"], listSchema);
  return Promise.all(
    servers
      .filter(({ source }) => source === "profile")
      .map(async ({ name }): Promise<HarnessMcpServer> => {
        const { error, status } = await read(["show", name], serverSchema);
        const names = { fixed: true as const, name, title: name };
        if (status === "ready") return { ...names, status: "on" };
        if (status === "needs_login") return { ...names, status: "sign-in" };
        return { ...names, detail: error || "It didn't start", status: "failed" };
      }),
  );
}

export const signInToFxMcpServer = (
  launch: HarnessProcessLaunch,
  name: string,
  signal: AbortSignal,
) =>
  startMcpServerSignInCommand(
    { ...launch, args: ["mcp", "login", "--no-browser", name] },
    name,
    signal,
  );
