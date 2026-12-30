import { fileHref } from "./fileHref.js";

/** Folders that people's and agents' files lie in, so an address of a website is none of these. */
const folders = "home|Users|root|tmp|private|var|opt|srv|mnt|media|Volumes|workspace|workspaces";
const start = String.raw`(?:\/(?:${folders})\/|~\/|[A-Za-z]:\\)`;
// Each match consumes a pair of delimiters or a word, including any escaped spaces.
// A missing closer stops at the line. No part of the pattern tries every possible split.
const token =
  /(^|[\s([])("[^"\n\r]*"|'[^'\n\r]*'|`[^`\n\r]*`|“[^“”\n\r]*”|‘[^‘’\n\r]*’|(?:\\ ?|[^\p{C}\s"'`<>()[\]{}|*?,;“”‘’\\])+)/gu;
const ending = /\.[a-z][a-z0-9]{0,7}$/iu;
const anyStart = new RegExp(start, "u");
const rooted = new RegExp(`^${start}`, "u");

/** Whether looking closer is worth it: most replies name no path. */
export const mayNamePath = (text: string): boolean =>
  anyStart.test(text) ||
  (text.includes(".") && text.includes(" ") && /(?:^|[\s([*_~|>])["']|[`“‘]|\\ /u.test(text));

/** Mixed-case command names that frequently precede a file argument even when capitalized. */
const mixedCaseCommands = new Set(["msbuild", "powershell", "pwsh", "robocopy"]);

/** Common lowercase CLI verbs kept plain in quoted spans too, while capitalized folder words work. */
const lowercaseCommands = new Set([
  "awk",
  "bash",
  "brew",
  "bun",
  "cargo",
  "cat",
  "chmod",
  "chown",
  "clang",
  "cmake",
  "cmd",
  "code",
  "cp",
  "curl",
  "deno",
  "diff",
  "docker",
  "echo",
  "env",
  "eslint",
  "ffmpeg",
  "find",
  "fish",
  "g++",
  "gcc",
  "gcloud",
  "gh",
  "git",
  "go",
  "gradle",
  "grep",
  "head",
  "java",
  "javac",
  "jest",
  "jq",
  "kubectl",
  "less",
  "ln",
  "ls",
  "make",
  "mkdir",
  "mv",
  "mvn",
  "nano",
  "node",
  "npm",
  "npx",
  "nvim",
  "open",
  "oxlint",
  "patch",
  "perl",
  "php",
  "pip",
  "pip3",
  "pnpm",
  "pnpx",
  "powershell",
  "prettier",
  "printf",
  "psql",
  "pwsh",
  "pytest",
  "python",
  "python3",
  "rg",
  "rm",
  "rsync",
  "ruby",
  "rustc",
  "scp",
  "sed",
  "sh",
  "sqlite3",
  "ssh",
  "sudo",
  "swift",
  "swiftc",
  "tail",
  "tar",
  "terraform",
  "time",
  "touch",
  "tsc",
  "tsx",
  "unzip",
  "uv",
  "vi",
  "vim",
  "vitest",
  "watch",
  "wget",
  "xargs",
  "xcodebuild",
  "yarn",
  "zip",
  "zsh",
]);

/** Exact uppercase HTTP, SQL, Dockerfile and shell keywords that start a command, not a file name. */
const uppercaseCommands = new Set([
  "ADD",
  "ALTER",
  "ARG",
  "CAT",
  "CMD",
  "COPY",
  "CP",
  "CREATE",
  "DELETE",
  "DIFF",
  "DROP",
  "ECHO",
  "ENTRYPOINT",
  "ENV",
  "FIND",
  "FROM",
  "GET",
  "HEAD",
  "INSERT",
  "LS",
  "MAKE",
  "MV",
  "OPTIONS",
  "PATCH",
  "POST",
  "PUT",
  "RM",
  "RUN",
  "SELECT",
  "UPDATE",
  "WORKDIR",
]);

const shellSyntax = /=|&&|\$[A-Za-z_]/u;
const binInvocation = /(?:^|[\\/])s?bin[\\/][^\\/]* /u;
const runnableEarlierWord = /\.(?:exe|bat|cmd|com|sh|bash|zsh|ps1|py|rb|pl|mjs|cjs)$/iu;
const isCliFlag = (word: string): boolean =>
  word === "--" || /^--[A-Za-z0-9]|^-[A-Za-z][A-Za-z0-9-]*$/u.test(word);

type PathKind = "inline" | "quoted" | "bare";

/** Rejects command invocations and ambiguous multi-word code spans before linking. */
function looksLikeCommand(body: string, path: string, kind: PathKind): boolean {
  if (!path.includes(" ")) return false;
  // Control characters were already rejected, so NUL cannot appear in `body`.
  const words = body
    .replaceAll("\\ ", "\u0000")
    .split(" ")
    .map((word) => word.replaceAll("\u0000", " "));
  if (words.length === 1) return kind === "inline" && path.startsWith(".");
  if (
    shellSyntax.test(body) ||
    binInvocation.test(body) ||
    words.slice(1).some((word) => isCliFlag(word) || word.startsWith("~/"))
  )
    return true;
  if (rooted.test(path)) return words.slice(0, -1).some((word) => runnableEarlierWord.test(word));
  const first = words[0]!;
  if (/^[^\p{L}\p{N}]/u.test(first)) return true;
  const firstBase = first.split(/[\\/]/u).at(-1) ?? first;
  if (mixedCaseCommands.has(firstBase.toLowerCase()) || uppercaseCommands.has(firstBase))
    return true;
  if (kind === "inline") {
    if (/^\p{Ll}/u.test(first)) return true;
    return words.slice(0, -1).some((word) => ending.test(word));
  }
  if (kind === "quoted") {
    if (lowercaseCommands.has(firstBase)) return true;
    return words.slice(0, -1).some((word) => runnableEarlierWord.test(word));
  }
  return true;
}

/** Without what ends a sentence. Step by step: a pattern would start anew at every dot. */
function withoutEnd(token: string): string {
  let end = token.length;
  while (end > 0 && ".:!…".includes(token[end - 1]!)) end -= 1;
  return token.slice(0, end);
}

export interface BarePath {
  readonly start: number;
  readonly end: number;
  readonly href: string;
}

/** Delimiters are not part of the name. Keep offsets in the original text, escapes and all. */
function fileAt(written: string, at: number, kind: PathKind): BarePath | null {
  const line = /:(\d{1,7})$/u.exec(written);
  const body = line ? written.slice(0, line.index) : written;
  const path = body.replaceAll("\\ ", " ");
  // Match the file source limit (imagePathMaxLength in core).
  if (path.length > 1_024 || !ending.test(path)) return null;
  // Relative paths are only recognized with explicitly marked spaces.
  if (!rooted.test(path) && (!path.includes(" ") || /^[~/\\]/u.test(path))) return null;
  const names = path.replace(/^[A-Za-z]:\\/u, "");
  if (
    /[\p{C}\s"'`<>()[\]{}|*?,;“”‘’]/u.test(path.replaceAll(" ", "")) ||
    /^ | [\\/]|[\\/] |\/\/|:/u.test(names) ||
    /(?:^|[\\/])\.\.[\\/]/u.test(path)
  )
    return null;
  if (looksLikeCommand(body, path, kind)) return null;
  const position = line && Number(line[1]) > 0 ? { line: Number(line[1]) } : {};
  try {
    return { start: at, end: at + written.length, href: fileHref({ path, ...position }) };
  } catch {
    // What no link can hold stays words. A reply is never lost over one.
    return null;
  }
}

/** Markdown has already removed the backticks. The entire span must be one file. */
export const inlineCodePath = (value: string): BarePath | null => fileAt(value, 0, "inline");

/** A whole path in an agent's words. Only opening it asks whether the file exists. */
export function barePaths(text: string): readonly BarePath[] {
  if (!mayNamePath(text)) return [];
  const paths: BarePath[] = [];
  for (const match of text.matchAll(token)) {
    const word = match[2]!;
    const quoted = /^["'`“‘]/u.test(word);
    const kind: PathKind = word.startsWith("`") ? "inline" : quoted ? "quoted" : "bare";
    const at = match.index + match[1]!.length;
    const path = quoted
      ? fileAt(word.slice(1, -1), at + 1, kind)
      : fileAt(withoutEnd(word), at, kind);
    if (path) paths.push(path);
  }
  return paths;
}
