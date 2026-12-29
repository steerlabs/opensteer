import { outsideName as cleanOutsideName } from "@opensteer/shared/outsideName";

/**
 * The proposed command as the person reviews it before approving: every argument, each under a
 * label in the Home's words, each value whole and exactly as proposed. One walk for every command
 * type, shared by the Home (which adds what it knows beside a value) and by every client, so no two
 * of them can show a proposal differently, and nothing the person approves is left out.
 */

/** A value the person approves, or a heading over the values inside it. */
export interface CommandReviewField {
  /** Where it is in the command, as a JSON Pointer: `/grant/resources/0/profileId`. */
  readonly path: string;
  /** How deep it sits: 0 for an argument of the command itself. */
  readonly depth: number;
  /** Its name in the Home's words. */
  readonly label: string;
  /** The value as proposed, whole; null on a heading over an object or a list. */
  readonly value: string | null;
}

/** What the Home adds beside one proposed value: what an id names, and what it is now. */
export interface CommandReviewNote {
  readonly path: string;
  /** What the id names, in the Home's words (a task's title, a profile's name). */
  readonly name?: string | undefined;
  /** When the thing came to be there, where another one has the same name. */
  readonly since?:
    { readonly did: "connected" | "added" | "started"; readonly at: string } | undefined;
  /** What it is now, where the Home can say and the proposal changes it. */
  readonly current?: string | undefined;
}

/** A field as a card shows it: the proposed value with what the Home said beside it. */
export interface CommandReviewRow extends CommandReviewField {
  readonly name: string | null;
  readonly since: CommandReviewNote["since"] | null;
  readonly current: string | null;
}

const labels: Readonly<Record<string, string>> = {
  accessMode: "Mode",
  accountAccess: "Proposed account access",
  expectedAccountAccess: "Account access when requested",
  agentConnectionId: "Connected agent",
  appId: "App",
  automationId: "Automation",
  connectionId: "Connected agent",
  deviceId: "Device",
  driverRunnerId: "Mac",
  environmentId: "Computer",
  expectedRevision: "As of version",
  grant: "What it may use",
  harnessId: "AI engine",
  harnessInstanceId: "AI engine account",
  label: "Name",
  machineId: "Device",
  profileId: "Browser profile",
  requestId: "Request",
  resources: "Chosen",
  runnerId: "Computer",
  scope: "Reach",
  taskId: "Task",
  tasks: "Tasks",
  threadId: "Task",
  triggerId: "Automation",
};

/** One step of a path, as a JSON Pointer writes it (RFC 6901): `~` and `/` escaped. */
function pointerStep(key: string): string {
  return key.replace(/~/gu, "~0").replace(/\//gu, "~1");
}

/** Where a value is in a command: a JSON Pointer, so no key can pass for nesting. */
export function commandPath(keys: readonly string[]): string {
  return keys.map((key) => `/${pointerStep(key)}`).join("");
}

/** A key the command's own schema could name: a plain identifier. */
const identifier = /^[A-Za-z][A-Za-z0-9]*$/u;

/**
 * A field's name as the Home says it: its own word, or its identifier in plain words. A key that
 * is not an identifier (one inside free-form data) is shown as the escaped data it is.
 */
export function commandFieldLabel(key: string): string {
  if (/^\d+$/u.test(key)) return String(Number(key) + 1);
  if (!identifier.test(key)) return commandValueText(key);
  if (Object.hasOwn(labels, key)) return labels[key]!;
  const words = key.replace(/([a-z0-9])([A-Z])/gu, "$1 $2").toLowerCase();
  return `${words[0]!.toUpperCase()}${words.slice(1)}`;
}

/** What may not reach a card as itself: controls, format and invisible characters, separators. */
const unseen = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;

const escaped = (character: string) => {
  const code = character.codePointAt(0)!;
  return code > 0xffff
    ? `\\u{${code.toString(16).toUpperCase()}}`
    : `\\u${code.toString(16).toUpperCase().padStart(4, "0")}`;
};

const unseenInScript = new RegExp(`^(?:${unseen.source}|[\\p{Cs}\\p{Zs}\\u2800])$`, "u");

// Read a standard emoji as one character. On engines without Unicode sets, recognize
// common professions, families, the rainbow flag, keycaps and emoji-style symbols.
const scriptCharacters =
  "unicodeSets" in RegExp.prototype
    ? new RegExp("\\p{RGI_Emoji}|.", "gsv")
    : new RegExp(
        [
          /[👨👩🧑]\p{Emoji_Modifier}?\u200D(?:[🌾🍳🎓🎤🎨🏫🏭💻💼🔧🔬🚀🚒]|[⚕⚖✈]\uFE0F)/u,
          /(?:👨\u200D[👨👩]|👩\u200D👩|[👨👩])\u200D(?:👧(?:\u200D[👧👦])?|👦(?:\u200D👦)?)/u,
          /🏳\uFE0F\u200D🌈|[#*0-9]\uFE0F\u20E3|(?!\p{Emoji_Presentation}|[#*0-9])\p{Emoji}\uFE0F/u,
          /./su,
        ]
          .map((part) => part.source)
          .join("|"),
        "gsu",
      );

// In a word both neighbors must belong to the same joining script.
const joiningPairs = [
  "Arabic",
  "Syriac",
  "Adlam",
  "Nko",
  "Mongolian",
  "Devanagari",
  "Bengali",
  "Gurmukhi",
  "Gujarati",
  "Oriya",
  "Tamil",
  "Telugu",
  "Kannada",
  "Malayalam",
  "Sinhala",
  "Myanmar",
  "Khmer",
].map((script) => new RegExp(`^\\p{scx=${script}}{2}$`, "u"));

/** Only for display. Keep the script's layout and the joiners that form words and emoji. */
export function scriptReviewText(value: string): string {
  const chars = value.match(scriptCharacters) ?? [];
  return chars
    .map((ch, i) => {
      if (ch === "\n" || ch === "\t" || (ch === "\r" && chars[i + 1] === "\n")) return ch;
      if (ch === "\r" || ch === "\u2028" || ch === "\u2029") return escaped(ch) + "\n";
      if (ch === " " || ch === "\u00A0" || ch === "\u202F") return ch;
      if (!unseenInScript.test(ch)) return ch;
      if (ch === "\u200C" || ch === "\u200D") {
        const left = chars[i - 1] ?? "";
        const right = chars[i + 1] ?? "";
        const join = left + ch + right;
        if (
          joiningPairs.some((pair) => pair.test(left + right)) &&
          cleanOutsideName(join, join.length) === join
        )
          return ch;
      }
      return escaped(ch);
    })
    .join("");
}

/**
 * A proposed value as typed data, whole and never cut: a string in quotes with every unseen
 * character escaped (so text can never pose as the escape for one), and `null`, `true`, `[]`,
 * `{}` as themselves. No two different values read the same.
 */
export function commandValueText(value: unknown): string {
  if (value === undefined) return "null";
  if (typeof value === "string") return JSON.stringify(value).replace(unseen, escaped);
  if (Array.isArray(value) && value.length === 0) return "[]";
  if (value !== null && typeof value === "object" && Object.keys(value).length === 0) return "{}";
  return JSON.stringify(value).replace(unseen, escaped);
}

/**
 * Every argument of a proposed command, in order, outermost first: a heading for each object or
 * list with anything in it, a value for everything else. Only the command's `type` (what the
 * card's sentence says) is not a field; nothing else is ever left out.
 */
export function commandReviewFields(
  command: Readonly<Record<string, unknown>>,
): readonly CommandReviewField[] {
  const fields: CommandReviewField[] = [];
  const walk = (value: unknown, keys: readonly string[], depth: number) => {
    const entries =
      Array.isArray(value) && value.length > 0
        ? value.map((item, index) => [String(index), item] as const)
        : value !== null &&
            typeof value === "object" &&
            !Array.isArray(value) &&
            Object.keys(value).length > 0
          ? Object.entries(value as Record<string, unknown>)
          : null;
    fields.push({
      path: commandPath(keys),
      depth,
      label: commandFieldLabel(keys.at(-1)!),
      value: entries ? null : commandValueText(value),
    });
    if (entries) for (const [child, item] of entries) walk(item, [...keys, child], depth + 1);
  };
  for (const [key, value] of Object.entries(command)) if (key !== "type") walk(value, [key], 0);
  return fields;
}

/**
 * The fields with what the Home said beside them; a note for a path not proposed is dropped. Left
 * out are the values the Home's words say, each named in `said` by its own path and never by one
 * over it, and a heading with nothing left under it.
 */
export function commandReviewRows(
  command: Readonly<Record<string, unknown>>,
  notes: readonly CommandReviewNote[] = [],
  said: readonly string[] = [],
): readonly CommandReviewRow[] {
  const byPath = new Map(notes.map((note) => [note.path, note]));
  const hidden = new Set(said);
  const fields = commandReviewFields(command);
  const left = fields.filter(({ path, value }) => value !== null && !hidden.has(path));
  return fields
    .filter((field) =>
      field.value === null
        ? left.some(({ path }) => path.startsWith(`${field.path}/`))
        : !hidden.has(field.path),
    )
    .map((field) => ({
      ...field,
      name: byPath.get(field.path)?.name ?? null,
      since: byPath.get(field.path)?.since ?? null,
      current: byPath.get(field.path)?.current ?? null,
    }));
}

/**
 * A whole object or value as review text, one line per value: how the Home says what is now.
 * Without the values that words say, by their paths in it (`commandReviewRows`).
 */
export function commandReviewText(value: unknown, said: readonly string[] = []): string {
  if (value === null || typeof value !== "object") return commandValueText(value);
  const lines = commandReviewRows(value as Record<string, unknown>, [], said).map(
    (row) => `${"  ".repeat(row.depth)}${row.label}${row.value === null ? "" : `: ${row.value}`}`,
  );
  return lines.length || said.length ? lines.join("\n") : commandValueText(value);
}

/**
 * Prose from outside the Home (an agent's reason), as a card shows it, attributed to its writer:
 * its lines kept, every control, format and invisible character removed, so nothing unseen turns
 * it around or hides in it.
 */
export function outsideProse(value: string): string {
  return value
    .replace(/\r\n?/gu, "\n")
    .split("\n")
    .map((line) => line.replace(unseen, ""))
    .join("\n")
    .trim();
}

/** The Home's own words as a client shows them: one line, with nothing unseen but its isolates. */
export function homeWords(value: string): string {
  return value
    .replace(/\s*[\r\n]+\s*/gu, " ")
    .replace(unseen, (character) => (/[\u2068\u2069]/u.test(character) ? character : ""))
    .trim();
}

/** How long a name inside the Home's “…” may be on a card or in its sentence: one limit for all. */
export const commandNameLimit = 80;

/** Every mark that reads as a quotation mark around a name, or could close the Home's own. */
const quoteMarks = /[\u0022“”„‟«»‹›〝〞〟＂❝❞❠⹂‶″״ʺ˝ˮ「」『』｢｣﹁﹂﹃﹄\u{1F676}-\u{1F678}]/gu;

/**
 * A name from outside the Home (a task's title, an automation's, an agent's label), to sit inside
 * the Home's “…”: cleaned as the repository cleans every outside name (`outsideName` in
 * `@opensteer/shared`: one line, no control, format or direction character), bounded, and with no
 * quote mark that could close the Home's own.
 */
export function outsideName(value: string, maximum = commandNameLimit): string {
  return cleanOutsideName(value, maximum).replace(quoteMarks, "'") || "(no name)";
}

const rightToLeft =
  /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFC\u{10800}-\u{10FFF}\u{1E800}-\u{1EFFF}]/u;

/** A name in the Home's quotes, in a direction of its own so it can't move the words around it. */
export function quotedName(value: string, maximum = commandNameLimit): string {
  const name = outsideName(value, maximum);
  return `“${rightToLeft.test(name) ? `\u2068${name}\u2069` : name}”`;
}

/** Several things in one sentence: "“Claude”, “Codex” and “Gemini”". */
export const nameList = (items: readonly string[]) =>
  items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;

/** Whom else a change of access is for: said once, by whatever shows the change. */
export const alsoCoversWords = (names: readonly string[]) =>
  names.length ? `It also covers ${nameList(names)}.` : null;

/** Names in quotes, each once: several things of the same name are said with their number. */
export function quotedNames(names: readonly string[], things: string): string[] {
  const count = new Map<string, number>();
  for (const name of names.map((value) => quotedName(value)))
    count.set(name, (count.get(name) ?? 0) + 1);
  return [...count].map(([name, times]) =>
    times > 1 ? `${times} ${things} called ${name}` : name,
  );
}
