import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { parse as parseModule } from "@babel/parser";
import { expect, it } from "vitest";

const repositoryRoot = path.resolve(import.meta.dirname, "..");

/**
 * Words a person reads never name Opensteer's insides. A person has an Opensteer, on a main
 * computer, with devices; they never read "this deployment", "your Home", "remote access",
 * "private network", "recovery key", "epoch" or "lease".
 *
 * This reads every string and JSX text in the web, phone, desktop and shared client sources,
 * leaving out what no screen draws: a thrown or constructed error (a screen never shows a caught
 * failure's own text: `tests/no-raw-failure-text.test.ts`), a log line, a type, an import and
 * a class name. It looks only for phrases that are never right in a sentence for a person, so
 * it stays quiet: "Home" alone is also a home screen, an Agent home or an app used as Home, and
 * "link", "server" or "transfer" are often the plain word (a web link, an MCP server, a file
 * transfer), so those are judged by people, not here.
 */
const neverShown =
  /\b(?:this|the|your|another|a|that) (?:Home|deployment)\b(?!\s+screen)|\bDeployments?\b|already[- ]paired|\bremote access\b|\bprivate network\b|\brecovery key\b|\bepochs?\b|\bleases?\b/iu;

/** Text that only developers read, kept in a source a person's screens also use. */
const allowed: readonly { readonly file: string; readonly text: RegExp; readonly why: string }[] = [
  {
    file: "packages/client/src/host/chat-screen-host.ts",
    text: /./u,
    why: "Each screen host's description of what it reads, for developers; no screen draws it.",
  },
  {
    file: "apps/mobile/src/client/mock-mode.ts",
    text: /^Mock deployment$/u,
    why: "The development preview's own name, shown only in a mock build.",
  },
  {
    file: "apps/desktop/src/connections/host-transport.ts",
    text: /^Deployment changed$/u,
    why: "A socket close reason between this app and its Host; never drawn.",
  },
  {
    file: "packages/client/src/connections/host-transport.ts",
    text: /^Deployment changed$/u,
    why: "A socket close reason between this app and its Host; never drawn.",
  },
  {
    file: "packages/client/src/connections/host-attachment-fence.ts",
    text: /^The selected deployment’s authority/u,
    why: "The abort reason for requests in flight; the shell says connection trouble in its own words.",
  },
  {
    file: "apps/desktop/src/secrets/personal-deployment-credentials.ts",
    text: /^Personal deployment secret/u,
    why: "Names a protected file inside this app's own failure text, which no screen shows.",
  },
  {
    file: "apps/desktop/src/secrets/protected-auth-store.ts",
    text: /Home sign-in/u,
    why: "Names a protected file inside this app's own failure text, which no screen shows.",
  },
  {
    file: "apps/desktop/src/supervisor/personal-database-snapshot.ts",
    text: /^Clear restored OAuth grants/u,
    why: "A note written into a restored database folder for whoever operates it.",
  },
  {
    file: "apps/desktop/src/browser/capture/tab-capture-service.ts",
    text: /^Tab capture lease is released\.$/u,
    why: "Why a tab capture ended, given to the capture's own stream; never drawn.",
  },
];

/** Calls whose arguments no screen draws. */
const silentCallees = /^(?:console|log|logger|debug|trace|assert|invariant|addIssue)$/u;

function sourcesUnder(directory: string): string[] {
  const absolute = path.join(repositoryRoot, directory);
  if (!existsSync(absolute)) return [];
  return readdirSync(absolute, { recursive: true, withFileTypes: true })
    .filter(
      (entry) =>
        entry.isFile() &&
        /\.tsx?$/u.test(entry.name) &&
        !/\.(?:test|test-support|fixture|stories)\.tsx?$/u.test(entry.name) &&
        !/-visual\.tsx?$/u.test(entry.name) &&
        !entry.name.endsWith(".d.ts"),
    )
    .map((entry) =>
      path.posix.join(
        directory,
        path.relative(absolute, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"),
      ),
    )
    .filter((file) => !/\/(?:mock|tests|journey|test-support|dev)\//u.test(file));
}

interface SyntaxNode {
  readonly type: string;
  readonly loc?: { readonly start: { readonly line: number } } | null;
  readonly [key: string]: unknown;
}

function isNode(value: unknown): value is SyntaxNode {
  return (
    typeof value === "object" && value !== null && typeof (value as SyntaxNode).type === "string"
  );
}

function calleeName(node: SyntaxNode): string | null {
  const callee = node.callee as SyntaxNode | undefined;
  if (!callee) return null;
  if (callee.type === "Identifier") return callee.name as string;
  if (callee.type === "MemberExpression") {
    const object = callee.object as SyntaxNode;
    return object.type === "Identifier" ? (object.name as string) : null;
  }
  return null;
}

/** A subtree no screen draws. */
function silent(node: SyntaxNode): boolean {
  switch (node.type) {
    case "ThrowStatement":
    case "ImportDeclaration":
    case "ExportAllDeclaration":
    case "TSLiteralType":
    case "TSTypeAnnotation":
    case "TSTypeAliasDeclaration":
    case "TSInterfaceDeclaration":
      return true;
    case "NewExpression": {
      const name = calleeName(node);
      return name !== null && /(?:Error|Exception|Superseded)$/u.test(name);
    }
    case "CallExpression": {
      // A schema's own validation message describes stored data, never a screen.
      const callee = node.callee as SyntaxNode;
      if (
        callee.type === "MemberExpression" &&
        /^(?:refine|superRefine|addIssue)$/u.test(String((callee.property as SyntaxNode).name))
      )
        return true;
      const name = calleeName(node);
      return name !== null && silentCallees.test(name);
    }
    case "JSXAttribute":
      return (node.name as SyntaxNode).name === "className";
    default:
      return false;
  }
}

function texts(node: SyntaxNode, found: { text: string; line: number }[]): void {
  if (silent(node)) return;
  const line = node.loc?.start.line ?? 0;
  if (node.type === "StringLiteral" || node.type === "JSXText")
    found.push({ line, text: String(node.value) });
  if (node.type === "TemplateLiteral")
    found.push({
      line,
      text: (node.quasis as SyntaxNode[])
        .map((quasi) => (quasi.value as { cooked: string | null }).cooked ?? "")
        .join("…"),
    });
  for (const [key, value] of Object.entries(node)) {
    if (key === "loc" || key === "start" || key === "end") continue;
    // An object key names a field; it is never drawn.
    if (key === "key" && node.type === "ObjectProperty" && !node.computed) continue;
    if (Array.isArray(value)) {
      for (const child of value) if (isNode(child)) texts(child, found);
    } else if (isNode(value)) texts(value, found);
  }
}

it("never shows a person the words for Opensteer's insides", () => {
  const files = [
    ...sourcesUnder("apps/web/src"),
    ...sourcesUnder("apps/mobile/src"),
    ...sourcesUnder("apps/desktop/src"),
    ...sourcesUnder("packages/client/src"),
  ];
  expect(files.length).toBeGreaterThan(500);
  const shown: string[] = [];
  for (const file of files) {
    const source = readFileSync(path.join(repositoryRoot, file), "utf8");
    const program = parseModule(source, {
      sourceType: "module",
      plugins: file.endsWith(".tsx") ? ["typescript", "jsx"] : ["typescript"],
      attachComment: false,
      errorRecovery: true,
    }).program as unknown as SyntaxNode;
    const found: { text: string; line: number }[] = [];
    texts(program, found);
    for (const { line, text } of found) {
      // A sentence, not an identifier, a path or a key.
      if (!/[A-Za-z]{2,} [A-Za-z]{2,}/u.test(text) || !neverShown.test(text)) continue;
      if (allowed.some((entry) => entry.file === file && entry.text.test(text))) continue;
      shown.push(`${file}:${line}: ${text.trim().slice(0, 140)}`);
    }
  }
  expect(shown).toEqual([]);
});
