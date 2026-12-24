import type { Plugin } from "esbuild";
import type TypeScript from "typescript-5";

/**
 * Emits JavaScript that is ASCII throughout. V8 keeps a module's source for as long as the process
 * runs, one byte a character while all of it is ASCII and two as soon as one is not: a single dash
 * in a comment costs a service its whole bundle over again.
 *
 * `charset: "ascii"` escapes strings, names and plain templates. esbuild leaves the rest as
 * written, and this finishes it: in a regular expression `\u2013` matches what the character did,
 * and in a comment it is only text. A tag can read its template as written (`strings.raw`), where
 * an escape is six characters and not one: unless it is known not to, the build stops, and its
 * author writes the escape. No line moves, so stack traces and source maps still name the right one.
 */
export const asciiOutput: Plugin = {
  name: "ascii-output",
  setup(build) {
    build.initialOptions.charset = "ascii";
    build.onEnd(async ({ outputFiles = [] }) => {
      const errors: { readonly text: string }[] = [];
      for (const file of outputFiles) {
        if (!/\.[cm]?js$/u.test(file.path) || !notAscii.test(file.text)) continue;
        try {
          file.contents = Buffer.from(await asciiSource(file.text));
        } catch (error) {
          errors.push({ text: `${file.path}: ${(error as Error).message}` });
        }
      }
      return { errors };
    });
  },
};

const notAscii = /\P{ASCII}/u;

/**
 * Tags that take their template's text and never how it was written: the client's sentences and
 * Kysely's `sql`. A bundle numbers a name it already has.
 */
const readsTextOnly = /^(?:sentence|sql)\d*$/u;

/** What esbuild left in JavaScript it printed with `charset: "ascii"`, escaped. */
export async function asciiSource(text: string): Promise<string> {
  const { default: ts } = await import("typescript-5");
  const escape = (part: string, source = parse(ts, part)) =>
    part.replace(/(\\*)(\P{ASCII}+)/gu, (_match, slashes: string, characters: string, at) => {
      const tag = templateTag(ts, source, at + slashes.length);
      if (tag !== undefined && !readsTextOnly.test(tag))
        throw new Error(
          `a template of ${tag} holds ${JSON.stringify(characters)}. Write ${escaped(characters)} in its source instead.`,
        );
      // `\–` in a regular expression is the dash itself: the escape takes over its backslash.
      return (slashes.length % 2 ? slashes.slice(1) : slashes) + escaped(characters);
    });
  // esbuild heads each module with its path, and few of thousands hold anything: only those are
  // parsed. A line of a template can look like a path, and what it cuts in two does not parse.
  const modules = text.split(/^(?=\/\/ \S)/mu);
  const parsed = modules.map((part) => (notAscii.test(part) ? parse(ts, part) : undefined));
  if (parsed.some((source) => source?.parseDiagnostics.length)) return escape(text);
  return modules
    .map((part, index) => {
      const source = parsed[index];
      return source ? escape(part, source) : part;
    })
    .join("");
}

function parse(ts: typeof TypeScript, text: string) {
  return ts.createSourceFile(
    "bundle.mjs",
    text,
    { jsDocParsingMode: ts.JSDocParsingMode.ParseNone, languageVersion: ts.ScriptTarget.ESNext },
    false,
    ts.ScriptKind.JS,
    // The compiler keeps what did not parse with the tree, and declares it only to itself.
  ) as TypeScript.SourceFile & { readonly parseDiagnostics: readonly unknown[] };
}

/** The tag of the template whose own text holds this position, if it is in one. */
function templateTag(
  ts: typeof TypeScript,
  source: TypeScript.SourceFile,
  at: number,
): string | undefined {
  let node: TypeScript.Node = source;
  let tag: string | undefined;
  for (;;) {
    if (ts.isTaggedTemplateExpression(node)) tag = node.tag.getText(source);
    const child: TypeScript.Node | undefined = ts.forEachChild(node, (each) =>
      each.end > at ? each : undefined,
    );
    // What precedes a node's first character is space and comments.
    if (!child || child.getStart(source) > at)
      return ts.isTemplateLiteralToken(node) ? tag : undefined;
    node = child;
  }
}

function escaped(text: string): string {
  return Array.from(
    { length: text.length },
    (_, index) => `\\u${text.charCodeAt(index).toString(16).padStart(4, "0")}`,
  ).join("");
}
