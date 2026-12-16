import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";
import { compareStableVersions } from "./engines.js";

const cli = "@anthropic-ai/claude-code";
const pin = new URL("../deploy/container/claude-code.json", import.meta.url);

async function manifest(name: string, tag: string, request: typeof fetch) {
  const response = await request(`https://registry.npmjs.org/${name}/${tag}`, {
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`npm returned ${response.status} for ${name}@${tag}`);
  return z
    .object({
      name: z.literal(name),
      version: z.string().regex(/^\d+\.\d+\.\d+$/u),
      dist: z.object({ integrity: z.string().regex(/^sha512-[a-zA-Z0-9+/]{86}==$/u) }),
    })
    .parse(await response.json());
}

/** The Runner image has an exact version independent of the supported desktop minimum. */
export async function containerClaudeUpdate(previous: string, request: typeof fetch = fetch) {
  const { version } = await manifest(cli, "latest", request);
  if (compareStableVersions(version, previous) <= 0) return undefined;
  const digest = async (architecture: "x64" | "arm64") => {
    const release = await manifest(`${cli}-linux-${architecture}`, version, request);
    if (release.version !== version)
      throw new Error(`Expected ${version} on Linux ${architecture}`);
    return Buffer.from(release.dist.integrity.slice("sha512-".length), "base64").toString("hex");
  };
  const [x64, arm64] = await Promise.all([digest("x64"), digest("arm64")]);
  return { version, sha512: { x64, arm64 } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: { help: { type: "boolean", short: "h" } } });
  if (values.help) {
    console.log(
      "Usage: pnpm exec tsx scripts/container-claude.ts\nUpdate the Claude Code version and both Linux checksums in deploy/container/claude-code.json.",
    );
    process.exit(0);
  }
  const current = z.object({ version: z.string() }).parse(JSON.parse(await readFile(pin, "utf8")));
  const next = await containerClaudeUpdate(current.version);
  if (next) await writeFile(pin, JSON.stringify(next, null, 2) + "\n");
}
