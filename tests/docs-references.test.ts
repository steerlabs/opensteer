import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

/**
 * Verifies that every repo-relative file path, relative Markdown link, and
 * `pnpm <script>` cited in agent-facing Markdown (`AGENTS.md`, `docs/**`,
 * `.agents/skills/**`, and `apps/runner/agent-skills/**`) exists.
 */
const root = fileURLToPath(new URL("..", import.meta.url));
const execFileAsync = promisify(execFile);

const generatedPrefixes = [
  "apps/web/public/agent-phone",
  "apps/desktop/generated-resources",
  "apps/desktop/generated-native",
  "apps/desktop/release",
  "apps/desktop/dist",
  "apps/agent-phone/build",
  "apps/agent-phone/app/build",
  "apps/agent-phone/fixture/build",
  "apps/mobile/ios",
  "apps/mobile/android",
] as const;

const pnpmBuiltins = new Set([
  "add",
  "approve-builds",
  "audit",
  "config",
  "dlx",
  "env",
  "exec",
  "help",
  "i",
  "install",
  "list",
  "ls",
  "outdated",
  "pack",
  "publish",
  "remove",
  "rm",
  "run",
  "start",
  "store",
  "test",
  "up",
  "update",
  "why",
]);

/**
 * Temporary allowlist for pre-existing or cross-branch broken references inside
 * `docs/` (owned by a parallel docs-consolidation branch). Remove entries as
 * `docs/` is updated or trimmed.
 */
const parallelDocsBranchAllowlist = new Set([
  "docs/ai-engines.md::../.agents/skills/upgrade-engines/SKILL.md",
  "docs/browser-sessions.md::../.agents/skills/browser-and-passwords/SKILL.md",
  "docs/cloud-computer-operations.md::scripts/verify-home-pooled-pod.sh",
  "docs/passwords.md::../.agents/skills/browser-and-passwords/SKILL.md",
  "docs/plugin-accounts.md::../.agents/skills/setup/references/plugin-accounts.md",
  "docs/telemetry.md::deploy/team",
]);

function isGeneratedPath(candidate: string): boolean {
  return (
    generatedPrefixes.some(
      (prefix) => candidate === prefix || candidate.startsWith(`${prefix}/`),
    ) ||
    candidate.includes("/dist/") ||
    candidate.includes("/.build/")
  );
}

function lineNumberAt(text: string, offset: number): number {
  let line = 1;
  for (let index = 0; index < offset; index += 1) {
    if (text.charCodeAt(index) === 10) line += 1;
  }
  return line;
}

function isAllowed(file: string, target: string): boolean {
  return parallelDocsBranchAllowlist.has(`${file}::${target}`);
}

async function trackedMarkdownFiles(): Promise<readonly string[]> {
  const { stdout } = await execFileAsync(
    "git",
    ["ls-files", "-z", "--", "AGENTS.md", "docs", ".agents/skills", "apps/runner/agent-skills"],
    { cwd: root, maxBuffer: 16 * 1024 * 1024 },
  );
  return stdout
    .split("\0")
    .filter((file) => file.endsWith(".md"))
    .sort();
}

async function workspaceScripts(): Promise<{
  readonly rootScripts: ReadonlySet<string>;
  readonly byPackage: ReadonlyMap<string, ReadonlySet<string>>;
}> {
  const rootPkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as {
    scripts?: Record<string, string>;
  };
  const rootScripts = new Set(Object.keys(rootPkg.scripts ?? {}));
  const { stdout } = await execFileAsync(
    "git",
    [
      "ls-files",
      "-z",
      "--",
      "apps/*/package.json",
      "packages/*/package.json",
      "packages/*/*/package.json",
    ],
    { cwd: root, maxBuffer: 16 * 1024 * 1024 },
  );
  const byPackage = new Map<string, ReadonlySet<string>>();
  for (const pkgPath of stdout.split("\0").filter(Boolean)) {
    const full = path.join(root, pkgPath);
    if (!existsSync(full)) continue;
    const pkg = JSON.parse(readFileSync(full, "utf8")) as {
      name?: string;
      scripts?: Record<string, string>;
    };
    if (pkg.name) byPackage.set(pkg.name, new Set(Object.keys(pkg.scripts ?? {})));
  }
  return { rootScripts, byPackage };
}

interface Segment {
  readonly kind: "prose" | "inline-code" | "fence";
  readonly lang: string;
  readonly text: string;
  readonly offset: number;
}

/** Splits Markdown into fenced code blocks, inline code spans, and prose with byte offsets. */
function segmentMarkdown(content: string): readonly Segment[] {
  const segments: Segment[] = [];
  const lines = content.split("\n");
  let offset = 0;
  let fenceLang: string | null = null;
  let fenceStart = 0;
  let fenceLines: string[] = [];
  let proseStart = 0;
  let proseLines: string[] = [];

  const flushProse = () => {
    if (proseLines.length === 0) return;
    const block = proseLines.join("\n");
    let cursor = 0;
    for (const match of block.matchAll(/`([^`\n]+(?:\n[^`\n]+)?)`/gu)) {
      const start = match.index!;
      if (start > cursor) {
        segments.push({
          kind: "prose",
          lang: "",
          text: block.slice(cursor, start),
          offset: proseStart + cursor,
        });
      }
      segments.push({
        kind: "inline-code",
        lang: "",
        text: match[1]!,
        offset: proseStart + start + 1,
      });
      cursor = start + match[0].length;
    }
    if (cursor < block.length) {
      segments.push({
        kind: "prose",
        lang: "",
        text: block.slice(cursor),
        offset: proseStart + cursor,
      });
    }
    proseLines = [];
  };

  for (const line of lines) {
    const fence = /^\s*```(\S*)/u.exec(line);
    if (fence) {
      if (fenceLang === null) {
        flushProse();
        fenceLang = fence[1] ?? "";
        fenceStart = offset + line.length + 1;
        fenceLines = [];
      } else {
        segments.push({
          kind: "fence",
          lang: fenceLang,
          text: fenceLines.join("\n"),
          offset: fenceStart,
        });
        fenceLang = null;
        proseStart = offset + line.length + 1;
      }
    } else if (fenceLang !== null) {
      fenceLines.push(line);
    } else {
      if (proseLines.length === 0) proseStart = offset;
      proseLines.push(line);
    }
    offset += line.length + 1;
  }
  flushProse();
  return segments;
}

const repoPathRe =
  /(?:^|[\s("'=])((?:apps|packages|scripts|tests|docs|deploy|evals|tooling|\.agents|\.claude|\.github)\/[A-Za-z0-9._/@-]+)(?=$|[\s)"',:;])/gu;
const pnpmRe = /\bpnpm\s+(?:--filter\s+(\S+)\s+|-w\s+)?([A-Za-z0-9:_-]+)/gu;
const codeFenceLangsToSkip = new Set(["ts", "tsx", "js", "jsx", "mjs", "cjs", "json", "mermaid"]);

describe("agent-facing documentation references", () => {
  it("resolves every cited repo path, relative link, and pnpm script", async () => {
    const [{ rootScripts, byPackage }, files] = await Promise.all([
      workspaceScripts(),
      trackedMarkdownFiles(),
    ]);
    const desktopScripts = byPackage.get("@opensteer/desktop") ?? new Set<string>();
    const failures: string[] = [];

    await Promise.all(
      files.map(async (file) => {
        let content: string;
        try {
          content = await readFile(path.join(root, file), "utf8");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
          throw error;
        }
        const directory = path.dirname(path.join(root, file));
        const segments = segmentMarkdown(content);

        for (const segment of segments) {
          if (segment.kind === "prose") {
            for (const match of segment.text.matchAll(/\[[^\]]+\]\(([^)\s]+)(?:\s+"[^"]*")?\)/gu)) {
              const raw = match[1]!;
              if (/^(?:https?:|mailto:|file:|#)/u.test(raw) || /[<>*${}]/u.test(raw)) continue;
              const target = raw.split("#")[0]!.split("?")[0]!;
              if (!target) continue;
              if (!existsSync(path.resolve(directory, target)) && !isAllowed(file, raw)) {
                const line = lineNumberAt(content, segment.offset + match.index!);
                failures.push(`${file}:${line}: broken link ${raw}`);
              }
            }
            continue;
          }

          if (segment.kind === "fence" && codeFenceLangsToSkip.has(segment.lang)) continue;

          // Check repo-relative paths inside inline code and shell fences.
          for (const match of segment.text.matchAll(repoPathRe)) {
            let candidate = match[1]!.replace(/[.,;:]+$/u, "");
            if (/[<>*${}…]/u.test(candidate)) continue;
            if (candidate.endsWith("/")) candidate = candidate.slice(0, -1);
            if (isGeneratedPath(candidate) || candidate === ".claude/rules") continue;
            if (/\bfrom\s+["']apps\//u.test(segment.text)) continue;
            if (existsSync(path.join(root, candidate))) continue;
            // Commands under `pnpm test:vm -- ...` start in `apps/desktop`.
            const absOffset = segment.offset + match.index!;
            const lineStart = content.lastIndexOf("\n", absOffset) + 1;
            const lineEnd = content.indexOf("\n", absOffset);
            const fullLine = content.slice(lineStart, lineEnd === -1 ? content.length : lineEnd);
            if (
              /\btest:vm\b/u.test(fullLine) &&
              existsSync(path.join(root, "apps/desktop", candidate))
            ) {
              continue;
            }
            if (isAllowed(file, candidate)) continue;
            const line = lineNumberAt(content, absOffset);
            failures.push(`${file}:${line}: missing path ${candidate}`);
          }

          // Check `pnpm <script>` and `pnpm --filter <pkg> <script>` invocations.
          for (const match of segment.text.matchAll(pnpmRe)) {
            const filterPkg = match[1];
            const cmd = match[2]!;
            if (cmd.startsWith("-") || pnpmBuiltins.has(cmd)) continue;
            const absOffset = segment.offset + match.index!;
            const line = lineNumberAt(content, absOffset);
            if (filterPkg) {
              if (/[<>*]/u.test(filterPkg)) continue;
              const scripts = byPackage.get(filterPkg);
              if (!scripts) {
                failures.push(
                  `${file}:${line}: unknown workspace package ${filterPkg} in pnpm --filter ${filterPkg} ${cmd}`,
                );
              } else if (!scripts.has(cmd)) {
                failures.push(`${file}:${line}: missing workspace script ${filterPkg} -> ${cmd}`);
              }
              continue;
            }
            const before = segment.text.slice(0, match.index!);
            if (/\bpnpm\s+test:vm\b/u.test(before)) {
              if (!desktopScripts.has(cmd) && !rootScripts.has(cmd)) {
                failures.push(`${file}:${line}: missing desktop/root script pnpm ${cmd}`);
              }
            } else if (!rootScripts.has(cmd)) {
              failures.push(`${file}:${line}: missing root script pnpm ${cmd}`);
            }
          }
        }
      }),
    );

    failures.sort();
    expect(failures).toStrictEqual([]);
  });
});
