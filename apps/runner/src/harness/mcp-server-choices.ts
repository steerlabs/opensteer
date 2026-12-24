import {
  replacePrivateFileAtomically,
  securePrivateDirectory,
} from "@opensteer/shared/atomicPrivateFile";
import { readPrivateJsonFile, type HarnessProviderState } from "@opensteer/harness";
import {
  maxMcpServers,
  McpServerNameSchema,
  McpServerSchema,
  type McpServer,
} from "@opensteer/protocol";
import { redactNetworkCredentials } from "@opensteer/shared/safeMessage";
import { join } from "node:path";
import { z } from "zod";

/**
 * What the person chose about one account's own MCP servers. It lives with the account on its
 * computer, as the engine's own sign-ins and configuration do, and goes when the account does.
 */
const McpServerChoicesSchema = z.object({
  off: z.array(McpServerNameSchema).max(maxMcpServers).readonly(),
  /**
   * Moves with every choice and every server signed in to. An engine started under another
   * revision holds other servers, so it serves no new Run.
   */
  revision: z.number().int().nonnegative(),
});
export type McpServerChoices = z.infer<typeof McpServerChoicesSchema>;

const none: McpServerChoices = { off: [], revision: 0 };
const maxBytes = 256 * 1_024;
/** One writer at a time per account: each change is made to what the last one left. */
const writes = new Map<string, Promise<unknown>>();

type AccountState = Pick<HarnessProviderState, "profileDirectory">;

const choicesFile = ({ profileDirectory }: AccountState) =>
  profileDirectory && join(profileDirectory, "mcp-servers.json");

/** With nothing chosen, or nothing readable, every server loads as the engine's own setup says. */
export async function readMcpServerChoices(account: AccountState): Promise<McpServerChoices> {
  const file = choicesFile(account);
  if (!file) return none;
  const read = await readPrivateJsonFile(file, maxBytes);
  const parsed = McpServerChoicesSchema.safeParse(read.state === "ok" ? read.value : undefined);
  return parsed.success ? parsed.data : none;
}

/** Turns one server on or off, or with no change says that one was signed in to. */
export async function updateMcpServerChoices(
  account: AccountState,
  change?: { readonly enabled: boolean; readonly name: string },
): Promise<void> {
  const file = choicesFile(account);
  if (!file || !account.profileDirectory) throw new Error("This account keeps no choices");
  const directory = account.profileDirectory;
  const write = (writes.get(file) ?? Promise.resolve())
    .catch(() => undefined)
    .then(async () => {
      const current = await readMcpServerChoices(account);
      const others = current.off.filter((name) => name !== change?.name);
      const next = {
        off: change?.enabled === false ? [...others, change.name] : others,
        revision: current.revision + 1,
      };
      await securePrivateDirectory(directory);
      await replacePrivateFileAtomically(file, JSON.stringify(McpServerChoicesSchema.parse(next)));
    });
  writes.set(file, write);
  try {
    await write;
  } finally {
    if (writes.get(file) === write) writes.delete(file);
  }
}

const line = (text: string, max: number) => text.replace(/\s+/gu, " ").trim().slice(0, max).trim();

/** Why a server failed can repeat what it was started with: its address, its headers, its keys. */
const withoutSecrets = (text: string, secrets: readonly string[]) =>
  redactNetworkCredentials(text, secrets)
    .replace(/\b(bearer|basic)\s+[^\s"',]+/giu, "$1 [REDACTED]")
    .replace(
      /([\w-]*(?:key|secret|token|password)["']?\s*[=:]\s*["']?)[^\s"'&,]+/giu,
      "$1[REDACTED]",
    );

/** What an engine reported, in words that fit where a person reads them. */
export function boundedMcpServers(
  servers: readonly McpServer[],
  secrets: readonly string[] = [],
): readonly McpServer[] {
  return servers
    .flatMap(({ detail, title, ...server }) => {
      const words = detail && line(withoutSecrets(detail, secrets), 300);
      const bounded = McpServerSchema.safeParse({
        ...server,
        title: line(title, 120) || server.name.slice(0, 120),
        ...(words ? { detail: words } : {}),
      });
      return bounded.success ? [bounded.data] : [];
    })
    .slice(0, maxMcpServers);
}
