import {
  BrowserSiteSchema,
  computerToolNamespace,
  imageGenerationToolName,
  isIntegrationGatewayTool,
  normalizeToolIdentity,
  opensteerToolNamespace,
  toolOutputRecord,
  utf8ByteLength,
  type IntegrationCallSubject,
  type ToolIdentity,
  type ToolOutput,
} from "@opensteer/core";
import { isRecord } from "@opensteer/shared/isRecord";
import { z } from "zod";
import { ChromeCookiesUnavailableReasonSchema } from "./browser-sources.js";
import {
  readComputerStepHeadline,
  readComputerUseResultHeadline,
} from "./computer-use-result-text.js";
import { SavedLoginUnavailableReasonSchema } from "./password-sign-in.js";

/**
 * What one tool call was, decided once on the Home from what the engine sent.
 *
 * Every engine names the same handful of acts its own way (`Bash`, `shell`,
 * `run_command`, `execute`), and the arguments that say what the act touched
 * stay on the Home with the call. A step is the call reduced to what a person
 * reads in a trace: what kind of act it was, whether it could change anything,
 * and the one thing it acted on. The Home stores it with the call's card, so
 * every app draws the same row without the call's arguments or output.
 *
 * A step never says how it reads: each app words it from these facts.
 */
const toolStepKinds = [
  /** A shell command. */
  "command",
  /** Reading a file. */
  "read",
  /** Searching file contents. */
  "search",
  /** Listing or finding files. */
  "list",
  /** Writing, editing, moving or deleting files. */
  "edit",
  "web-search",
  /** Fetching one page from the web. */
  "web-page",
  /** The agent's own plan or to-do list. */
  "plan",
  /** Starting or tending the engine's own subagent. */
  "delegate",
  "image",
  /** Finding what tools, apps or devices there are. */
  "tools",
  /** A call through a connected app (Slack, Gmail), or asking for one. */
  "integration",
  /** Looking at or acting in an app on a Mac, or on a phone. */
  "computer",
  /** One of Opensteer's own tools: tasks, browser, sign-in, automations. */
  "home",
  /** A tool of another MCP server. */
  "mcp",
  "other",
] as const;
export type ToolStepKind = (typeof toolStepKinds)[number];

/** `read` changes nothing outside the agent; `write` may have. */
const ToolStepEffectSchema = z.enum(["read", "write"]);
export type ToolStepEffect = z.infer<typeof ToolStepEffectSchema>;

const site = BrowserSiteSchema;
/** A saved login's outcome. Parsing keeps only these fields: never the reference that fills it. */
const LoginAccessSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ready"), site, account: z.string().max(200) }),
  z.object({ status: z.literal("pending"), site, replayed: z.boolean() }),
  z.object({ status: z.literal("declined"), site }),
  z.object({
    status: z.literal("unavailable"),
    site,
    reason: SavedLoginUnavailableReasonSchema,
  }),
]);
export type LoginAccessResult = z.infer<typeof LoginAccessSchema>;
/** A Chrome sign-in copy's outcome. */
const ChromeAccessSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("copied"),
    site,
    sourceName: z.string().min(1).max(120),
    profileName: z.string().max(200).nullable(),
  }),
  z.object({ status: z.literal("pending"), site, replayed: z.boolean() }),
  z.object({ status: z.literal("declined"), site }),
  z.object({
    status: z.literal("unavailable"),
    site,
    reason: ChromeCookiesUnavailableReasonSchema,
  }),
]);
export type ChromeAccessResult = z.infer<typeof ChromeAccessSchema>;
/** A card use's outcome. */
const CardAccessSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.enum(["ready", "pending", "resolved", "declined", "needs-approval"]),
    site: z.url().max(2048),
  }),
  z.object({
    status: z.literal("unavailable"),
    site: z.url().max(2048),
    reason: z.string().min(1).max(64),
  }),
]);
export type CardAccessResult = z.infer<typeof CardAccessSchema>;

const AccessResultSchema = z.discriminatedUnion("credential", [
  z.object({ credential: z.literal("login"), result: LoginAccessSchema }),
  z.object({ credential: z.literal("chrome"), result: ChromeAccessSchema }),
  z.object({ credential: z.literal("card"), result: CardAccessSchema }),
]);
export type AccessStepResult = z.infer<typeof AccessResultSchema>;

/** Bounds, in UTF-16 units, of what a step keeps from the call. */
const limits = {
  action: 64,
  description: 200,
  line: 240,
  name: 160,
  path: 400,
  paths: 12,
  subject: 240,
  target: 400,
} as const;
/**
 * A step rides on every card of a trace; this bounds its JSON. A step whose
 * words are heavy in bytes (escapes, wide characters) keeps less of them.
 */
export const toolStepMaxBytes = 4 * 1024;

const ToolStepResultSchema = z.strictObject({
  /** What came back, in the tool's own first sentence: a computer step's headline. */
  line: z.string().min(1).max(limits.line).optional(),
  /** Why it failed, when the failure never reached what it addressed. */
  error: z.string().min(1).max(limits.line).optional(),
  /** The engine asked the person to run the call and was told no, so it never ran. */
  declined: z.literal(true).optional(),
  /** A sign-in or card step: how far it got. */
  access: AccessResultSchema.optional(),
});
export type ToolStepResult = z.infer<typeof ToolStepResultSchema>;

const toolStepShape = {
  kind: z.enum(toolStepKinds),
  effect: ToolStepEffectSchema,
  /** The tool's own name, when the card's identity is a wrapper or an app reads it by name. */
  name: z.string().min(1).max(limits.name).optional(),
  /** Which of its actions the tool took: `rename`, `pause`, `click`, a Codex read. */
  action: z.string().min(1).max(limits.action).optional(),
  /** What it acted on, verbatim: a command, a query, a pattern, a URL, a prompt. */
  target: z.string().min(1).max(limits.target).optional(),
  /** The engine's own words for the step, such as a command's description. */
  description: z.string().min(1).max(limits.description).optional(),
  /** Files it read or changed. */
  paths: z.array(z.string().min(1).max(limits.path)).min(1).max(limits.paths).optional(),
  /** What it named: a task's title, a site, an MCP server, the file names a read gave. */
  subject: z.string().min(1).max(limits.subject).optional(),
  /** Set once the call returned something worth reading without its output. */
  result: ToolStepResultSchema.optional(),
};

export const ToolStepSchema = z
  .strictObject(toolStepShape)
  .refine((step) => utf8ByteLength(JSON.stringify(step)) <= toolStepMaxBytes);
export type ToolStep = z.infer<typeof ToolStepSchema>;

/**
 * A step as an app reads it. A newer Home may know kinds and results this
 * app does not: they read as `other`, never as a page that fails to load.
 */
export const ToolStepViewSchema = z.object({
  ...toolStepShape,
  kind: z.enum(toolStepKinds).catch("other"),
  effect: ToolStepEffectSchema.catch("write"),
  action: z.string().max(limits.action).optional().catch(undefined),
  name: z.string().max(limits.name).optional().catch(undefined),
  target: z.string().max(limits.target).optional().catch(undefined),
  description: z.string().max(limits.description).optional().catch(undefined),
  paths: z.array(z.string().max(limits.path)).max(limits.paths).optional().catch(undefined),
  subject: z.string().max(limits.subject).optional().catch(undefined),
  result: z
    .object({
      line: z.string().max(limits.line).optional().catch(undefined),
      error: z.string().max(limits.line).optional().catch(undefined),
      declined: z.literal(true).optional().catch(undefined),
      access: AccessResultSchema.optional().catch(undefined),
    })
    .optional()
    .catch(undefined),
});

/** How the call ended, as the card says it. `stopped` is a call whose effect is unknown. */
export type ToolCardStatus = "declined" | "done" | "failed" | "running" | "stopped";

/* ---- Classifying a call ---- */

export interface ToolCallFacts {
  readonly tool: ToolIdentity | null;
  /** Arguments as the Home keeps them: redacted first, so a step never holds what storage drops. */
  readonly arguments: unknown;
  /** What an integration gateway call addressed, as the Home resolved it. */
  readonly integration: IntegrationCallSubject | null;
}

/**
 * What a call was, from its identity and arguments. Pure and cheap: the Home
 * runs it inside the insert that records the call, and again when a call's
 * provisional arguments are replaced.
 */
export function classifyToolCall(call: ToolCallFacts): ToolStep {
  if (!call.tool) return { kind: "other", effect: "write" };
  const { identity, args } = effectiveToolCall(call.tool, call.arguments);
  const { name, namespace } = identity;

  if (name === imageGenerationToolName)
    return step({ kind: "image", effect: "write", target: stringField(args, "prompt") });

  if (isIntegrationGatewayTool(identity) || namespace === computerToolNamespace)
    return gatewayStep(name, args, call.integration);

  if (namespace === opensteerToolNamespace) return homeStep(name, args);

  if (namespace === "claude" && name === "ToolSearch")
    return step({
      kind: "tools",
      effect: "read",
      action: "load",
      target: stringField(args, "query"),
    });
  if (name === "getMcpTools" || name === "get_mcp_tools")
    return step({
      kind: "tools",
      effect: "read",
      action: "mcp",
      subject: stringField(args, "server", "serverName"),
    });

  // Claude's Monitor watches a WebSocket instead of a command when it has one.
  if (namespace === "claude" && name === "Monitor" && commandFrom(args) === null)
    return step({
      kind: "other",
      effect: "write",
      name,
      target: isRecord(args) ? stringField(args.ws, "url") : null,
      description: stringField(args, "description"),
    });

  switch (toolKinds.get(`${namespace}/${name}`)) {
    case "command":
      return commandStep(args);
    case "read": {
      const paths = pathsFrom(args);
      return step({
        kind: "read",
        effect: "read",
        paths,
        target: paths.length ? null : stringField(args, "query", "Query"),
      });
    }
    case "search":
      return step({
        kind: "search",
        effect: "read",
        target: stringField(args, "pattern", "Pattern", "query", "Query", "regex"),
        paths: pathsFrom(args),
      });
    case "list":
      return step({
        kind: "list",
        effect: "read",
        target: stringField(args, "pattern", "Pattern", "globPattern", "glob"),
        paths: pathsFrom(args),
      });
    case "edit":
      return step({ kind: "edit", effect: "write", paths: pathsFrom(args) });
    case "web-search":
      return webSearchStep(args);
    case "web-page":
      return step({ kind: "web-page", effect: "read", target: stringField(args, "url", "Url") });
    case "plan":
      return step({ kind: "plan", effect: "read", target: planSummary(args) });
    case "delegate":
      return step({
        kind: "delegate",
        effect: "write",
        action: delegateActions.get(`${namespace}/${name}`) ?? "spawn",
        target:
          stringField(args, "description", "role", "Role") ??
          stringField(args, "prompt", "Prompt", "message"),
      });
  }

  if (namespace.startsWith("mcp:"))
    return step({
      kind: "mcp",
      effect: "write",
      name,
      subject: namespace.slice("mcp:".length),
      target: summarizeUnknown(args),
    });
  return step({ kind: "other", effect: "write", name, target: summarizeUnknown(args) });
}

/**
 * What the call came to, read once from its output when it returns. Only what
 * a row needs is kept: a computer step's headline, a sign-in's outcome, and
 * whether the call was declined. The output itself stays with the call.
 */
export function settleToolStep(
  started: ToolStep,
  call: {
    readonly tool: ToolIdentity | null;
    readonly output: Pick<ToolOutput, "text">;
    readonly isError: boolean;
    /** The engine said the person declined the call. */
    readonly declined?: boolean;
  },
): ToolStep {
  const { result: _earlier, ...base } = started;
  const result: Writable<ToolStepResult> = {};
  const text = call.output.text;
  if (started.kind === "computer") {
    const headline = call.tool?.name.startsWith("computer.")
      ? readComputerStepHeadline(text) || null
      : readComputerUseResultHeadline(text);
    if (headline) result.line = clip(headline, limits.line);
    else if (call.isError) {
      const reason = firstLine(text).trim();
      if (reason) result.error = clip(reason, limits.line);
    }
  }
  if (started.kind === "home" && !call.isError) {
    // A sign-in the person turned down is a call that returned: its row says so from here.
    const access = accessResult(started.name, text);
    if (access) result.access = access;
  }
  if (call.declined) result.declined = true;
  return step({ ...base, ...(Object.keys(result).length ? { result } : {}) });
}

/**
 * Whether `settleToolStep` reads anything from a returned call's output for
 * this step: a computer step's headline, a sign-in's or card's outcome. Every
 * other step settles from how the call ended alone.
 */
export function settlesFromOutput(step: Pick<ToolStep, "kind" | "name">): boolean {
  return (
    step.kind === "computer" || (step.kind === "home" && accessCredentials.has(step.name ?? ""))
  );
}

/** Classification and settlement together, for a call already finished: a fixture or a mock. */
export function toolCallStep(
  call: ToolCallFacts & {
    readonly output?: Pick<ToolOutput, "text"> | undefined;
    readonly isError?: boolean;
    readonly declined?: boolean;
  },
): ToolStep {
  const started = classifyToolCall(call);
  return call.output
    ? settleToolStep(started, {
        tool: call.tool,
        output: call.output,
        isError: call.isError ?? false,
        ...(call.declined ? { declined: true } : {}),
      })
    : started;
}

/** How a card reads its call's end, from what the Home recorded. */
export function toolCardStatus(call: {
  readonly status: "open" | "completed" | "interrupted";
  readonly isError: boolean | null;
  readonly step: Pick<ToolStep, "result">;
}): ToolCardStatus {
  if (call.status === "open") return "running";
  if (call.status === "interrupted") return "stopped";
  if (call.step.result?.declined) return "declined";
  return call.isError ? "failed" : "done";
}

/* ---- The pieces ---- */

type Writable<T> = { -readonly [K in keyof T]: T[K] };

type StepInput = {
  readonly [K in keyof ToolStep]?: K extends "kind" | "effect" ? ToolStep[K] : ToolStep[K] | null;
} & Pick<ToolStep, "effect" | "kind">;

/**
 * A step with its fields cut to their bounds and empty ones left out. While
 * its JSON is over `toolStepMaxBytes`, every bound halves; at a thirty-second
 * of them any step fits, since only its access result is left whole.
 */
function step(input: StepInput): ToolStep {
  let scale = 1;
  let out = bounded(input, scale);
  while (scale > 1 / 32 && utf8ByteLength(JSON.stringify(out)) > toolStepMaxBytes) {
    scale /= 2;
    out = bounded(input, scale);
  }
  return out;
}

function bounded(input: StepInput, scale: number): ToolStep {
  const bound = (limit: number) => Math.max(1, Math.floor(limit * scale));
  const out: Writable<ToolStep> = { kind: input.kind, effect: input.effect };
  for (const key of ["name", "action", "target", "description", "subject"] as const) {
    const value = input[key]?.trim();
    if (value) out[key] = clip(value, bound(limits[key]));
  }
  const paths = (input.paths ?? [])
    .filter((path) => path.trim())
    .slice(0, bound(limits.paths))
    .map((path) => clip(path, bound(limits.path)));
  if (paths.length) out.paths = paths;
  if (input.result) {
    const { line, error, ...kept } = input.result;
    out.result = {
      ...kept,
      ...(line ? { line: clip(line, bound(limits.line)) } : {}),
      ...(error ? { error: clip(error, bound(limits.line)) } : {}),
    };
  }
  return out;
}

/** The text at most `max` units long, cut on a code point and ended with an ellipsis. */
function clip(text: string, max: number): string {
  return text.length <= max ? whole(text) : `${whole(text.slice(0, max - 1))}…`;
}

/** Without a high surrogate cut from its pair: JSON stores refuse one alone. */
function whole(text: string): string {
  const last = text.charCodeAt(text.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? text.slice(0, -1) : text;
}

/**
 * A call's canonical identity and its own arguments across every engine,
 * including a call an agent made through a `mcpToolCall` wrapper whose
 * arguments name the server and tool and carry the tool's arguments inside.
 */
function effectiveToolCall(
  tool: ToolIdentity,
  args: unknown,
): { readonly identity: ToolIdentity; readonly args: unknown } {
  const identity = normalizeToolIdentity(tool);
  if (identity.name !== "mcpToolCall" || !isRecord(args)) return { identity, args };
  const server = stringField(args, "server", "serverName", "server_name");
  const inner = stringField(args, "tool", "name", "toolName", "tool_name");
  if (!server || !inner) return { identity, args };
  const lower = server.toLowerCase();
  const own = [args.arguments, args.args, args.input].find(isRecord) ?? {};
  return {
    identity: normalizeToolIdentity({
      namespace:
        lower === "opensteer" || lower === "opensteer-direct"
          ? opensteerToolNamespace
          : `mcp:${lower}`,
      name: inner,
    }),
    args: own,
  };
}

function commandStep(args: unknown): ToolStep {
  const command = commandFrom(args);
  const description = stringField(args, "description", "toolSummary");
  const target = command === null ? null : withoutWorkingDirectory(command);
  if (command?.includes("OPENSTEER_BROWSER_HARNESS"))
    return step({ kind: "command", effect: "write", action: "browser", target, description });
  return codexCommandStep(args) ?? step({ kind: "command", effect: "write", target, description });
}

/**
 * Codex parses every command it runs into what the command does. When all of
 * a command's parts are reads, or all searches, the step is that: a `cat` is
 * a read however it was spelled.
 */
function codexCommandStep(args: unknown): ToolStep | null {
  if (!isRecord(args) || !Array.isArray(args.commandActions)) return null;
  const actions = args.commandActions.filter(isRecord);
  if (actions.length === 0 || actions.length !== args.commandActions.length) return null;
  const type = actions[0]?.type;
  if (!actions.every((action) => action.type === type)) return null;
  const shown = actions
    .map((action) => (typeof action.command === "string" ? action.command : ""))
    .filter(Boolean)
    .join(" && ");
  const strings = (key: string): string[] =>
    actions.flatMap((action) => {
      const value = action[key];
      return typeof value === "string" && value ? [value] : [];
    });
  switch (type) {
    case "read": {
      const names = strings("name");
      return step({
        kind: "read",
        effect: "read",
        action: "command",
        paths: strings("path"),
        target: shown,
        subject: names.length === 1 ? names[0] : null,
      });
    }
    case "search":
      return step({
        kind: "search",
        effect: "read",
        action: "command",
        target: shown,
        subject: actions.length === 1 ? stringField(actions[0], "query") : null,
      });
    case "listFiles":
      return step({ kind: "list", effect: "read", action: "command", target: shown });
    default:
      return null;
  }
}

function webSearchStep(args: unknown): ToolStep {
  const action = isRecord(args) && isRecord(args.action) ? args.action : null;
  if (action?.type === "openPage" || action?.type === "findInPage")
    return step({ kind: "web-page", effect: "read", target: stringField(action, "url") });
  return step({
    kind: "web-search",
    effect: "read",
    target:
      stringField(args, "query", "Query", "search_term", "searchTerm") ??
      stringField(action, "query"),
  });
}

/**
 * The integration gateway and the Home's own computer steps, read by what each
 * call addressed. A call on an app or phone the Home resolved is a computer
 * step; reading how to act on one is a lookup.
 */
function gatewayStep(
  name: string,
  args: unknown,
  subject: IntegrationCallSubject | null,
): ToolStep {
  const place = subject?.computerApp ?? subject?.phone ?? null;
  if (name === "computer_use") return step({ kind: "computer", effect: "write", action: "code" });
  if (place && subject && name !== "plugin_describe" && name !== "plugin_search")
    return step({ kind: "computer", effect: subject.effect, action: computerAction(name, args) });
  const onComputer = stringField(args, "computerId") !== null;
  switch (name) {
    case "plugin_call": {
      const input = isRecord(args) && isRecord(args.calls) ? args.calls : args;
      const calls = isRecord(args) && Array.isArray(args.calls) ? args.calls : null;
      return step({
        kind: "integration",
        effect: subject?.effect ?? "write",
        action: "call",
        target: stringField(input, "path") ?? (calls ? stringField(calls[0], "path") : null),
      });
    }
    case "plugin_describe":
      return place
        ? step({ kind: "computer", effect: "read", action: "describe" })
        : step({ kind: "tools", effect: "read", action: "describe" });
    case "plugin_search":
      return step({
        kind: "tools",
        effect: "read",
        action: onComputer ? "apps" : "search",
        target: stringField(args, "query"),
      });
    case "computer_apps":
      return step({
        kind: "tools",
        effect: "read",
        action: onComputer ? "apps" : "devices",
        target: stringField(args, "query"),
      });
    case "app_access_request":
      return step({
        kind: "integration",
        effect: "write",
        action: stringField(args, "server") ? "server-access" : "access",
        target: stringField(args, "reason"),
      });
    default:
      // A gateway tool this Home does not know yet: named, never read from its
      // arguments, which carry opaque references rather than words.
      return step({ kind: "integration", effect: subject?.effect ?? "write", name });
  }
}

/**
 * What a computer step does, from its operation or the first thing its batch
 * does: a wait only paces the actions around it, so a batch is named by its
 * first action that is not one. A batch of waits is a wait.
 */
function computerAction(name: string, args: unknown): string | null {
  const operation = name.startsWith("computer.") ? name.slice("computer.".length) : null;
  const inner = isRecord(args) && isRecord(args.arguments) ? args.arguments : null;
  const actions = Array.isArray(inner?.actions) ? inner.actions.filter(isRecord) : [];
  const first = actions.find((action) => action.type !== "wait");
  if (actions.length > 0 && first === undefined) return "wait";
  if (operation && operation !== "act") return operation;
  return typeof first?.type === "string" ? first.type : operation;
}

/**
 * One of Opensteer's own tools. Its name says what it is; the one argument
 * that changes how it reads (an action, a flag, a target) is its `action`,
 * and the one it named is its `subject`.
 */
function homeStep(name: string, args: unknown): ToolStep {
  return step({
    kind: "home",
    effect: homeReads.test(name) || stringField(args, "action") === "list" ? "read" : "write",
    name,
    action: homeAction(name, args),
    subject:
      name === "browser_session_open"
        ? null
        : name === "opensteer_task_create" || name === "opensteer_task_delegate"
          ? (stringField(args, "title") ?? firstLine(stringField(args, "message") ?? ""))
          : name === "access_request"
            ? // The agent's own reason, which is what the person reads beside the ask.
              stringField(args, "reason")
            : stringField(args, "title", "name", "site", "directory"),
  });
}
const homeReads =
  /(?:^|_)(?:list|read|status|wait|catalog|skills|resources|commands|state|search)$/u;

function homeAction(name: string, args: unknown): string | null {
  const record = isRecord(args) ? args : {};
  switch (name) {
    case "opensteer_task_update":
      return record.done === true ? "done" : record.done === false ? "reopen" : "rename";
    case "opensteer_messaging_bridge_update":
      return record.paused === false ? "resume" : "pause";
    case "background_wait":
      return record.waiting === false ? "clear" : "wait";
    case "browser_session_open":
      return stringField(args, "sessionId")
        ? "existing"
        : stringField(args, "profileId")
          ? "profile"
          : "fresh";
    case "access_request": {
      // What was asked for: the ask's kind, with a Mac's Full Disk Access named apart.
      const ask = isRecord(record.ask) ? record.ask : {};
      return ask.access === "full_disk_access" ? "full_disk_access" : stringField(ask, "kind");
    }
    default:
      return stringField(args, "action", "target", "access");
  }
}

/** Opensteer's tools whose output says how far a sign-in or card use got. */
const accessCredentials = new Map<string, AccessStepResult["credential"]>([
  ["saved_login_request", "login"],
  ["chrome_cookies_request", "chrome"],
  ["card_request", "card"],
]);

/** What a sign-in or card step came to, from the record its output leads with. */
function accessResult(name: string | undefined, text: string): AccessStepResult | undefined {
  const credential = accessCredentials.get(name ?? "");
  if (credential === undefined) return undefined;
  // Parsing keeps what a row reads; the reference that fills a login, or the
  // Request that asked, stays in the output.
  const parsed = AccessResultSchema.safeParse({ credential, result: toolOutputRecord(text) });
  return parsed.success ? parsed.data : undefined;
}

/* ---- Arguments ---- */

export function commandFrom(args: unknown): string | null {
  if (!isRecord(args)) return null;
  const command = args.command ?? args.cmd ?? args.command_line ?? args.CommandLine;
  if (typeof command === "string" && command.trim()) return displayCommand(command);
  if (Array.isArray(command) && command.length > 0) {
    const parts = command.map(String);
    const [program, flag, script] = parts;
    if (
      parts.length === 3 &&
      program &&
      flag &&
      script &&
      isShell(program) &&
      /^-l?c$|^-cl$/u.test(flag)
    )
      return script.trim();
    return parts.map(shellWord).join(" ");
  }
  return null;
}

/** One argv word as a shell would need it typed. */
function shellWord(word: string): string {
  return /^[\w@%+=:,./-]+$/u.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;
}

/**
 * The command a person would type. Engines wrap every command in a login
 * shell (`/bin/zsh -lc "…"`); that wrapper is how it ran, not what it was.
 */
export function displayCommand(command: string): string {
  const trimmed = command.trim();
  const wrapped = /^(\S+)\s+-(?:l?c|cl)\s+([\s\S]+)$/u.exec(trimmed);
  if (!wrapped?.[1] || !wrapped[2] || !isShell(wrapped[1])) return trimmed;
  const script = wrapped[2].trim();
  const quote = script[0];
  if ((quote !== "'" && quote !== '"') || script.length < 2 || !script.endsWith(quote))
    return script;
  const body = script.slice(1, -1);
  // Only a script that is one quoted word unwraps; `sh -c 'a' 'b'` passes more
  // than a script, and stripping its outer quotes would print a different command.
  if (quote === "'")
    return body.replaceAll(`'\\''`, "").includes("'")
      ? script
      : body.replaceAll(`'\\''`, "'").trim();
  return /(^|[^\\])"/u.test(body) ? script : body.replace(/\\([\\"$`])/gu, "$1").trim();
}

function isShell(program: string): boolean {
  return /^(?:\S*\/)?(?:ba|z|da|fi)?sh$/u.test(program);
}

/** A trace row drops the `cd` that only says where the command ran. */
function withoutWorkingDirectory(command: string): string {
  return command.replace(/^cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*&&\s*/u, "");
}

function pathsFrom(args: unknown): string[] {
  if (!isRecord(args)) return [];
  for (const key of [
    "file_path",
    "path",
    "Path",
    "filePath",
    "notebook_path",
    "target_file",
    "TargetFile",
    "absolute_path",
    "AbsolutePath",
    "DirectoryPath",
    "SearchDirectory",
  ]) {
    const value = args[key];
    if (typeof value === "string" && value) return [value];
  }
  const changes = args.changes;
  if (isRecord(changes)) return Object.keys(changes);
  if (Array.isArray(changes))
    return changes.flatMap((change) =>
      isRecord(change) && typeof change.path === "string" ? [change.path] : [],
    );
  return [];
}

/** Plan payloads differ per engine; the step in flight is the one to show. */
function planSummary(args: unknown): string | null {
  if (!isRecord(args)) return null;
  const steps = args.plan ?? args.todos ?? args.steps;
  if (!Array.isArray(steps)) return stringField(args, "explanation", "plan", "subject");
  const active = steps.find(
    (candidate) =>
      isRecord(candidate) && (candidate.status === "in_progress" || candidate.status === "pending"),
  );
  const chosen = active ?? steps.at(-1);
  if (typeof chosen === "string") return chosen;
  return isRecord(chosen) ? stringField(chosen, "step", "content", "title", "activeForm") : null;
}

function stringField(args: unknown, ...keys: string[]): string | null {
  if (!isRecord(args)) return null;
  for (const key of keys) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return null;
}

function summarizeUnknown(args: unknown): string | null {
  if (typeof args === "string") return args;
  if (!isRecord(args)) return null;
  const first = Object.values(args).find((value) => typeof value === "string");
  return typeof first === "string" ? first : null;
}

/** The first line with words in it, read without copying the rest of a long output. */
function firstLine(text: string): string {
  const start = text.search(/\S/u);
  if (start < 0) return "";
  const end = text.indexOf("\n", start);
  return text.slice(start, end < 0 ? undefined : end);
}

/** Every engine's name for each kind of act it shares with the others. */
/**
 * What a delegate call does to its subagent, for the calls that do not start
 * one: a call that waits on, writes to, reads or stops a subagent is not
 * another subagent run. Every other delegate call starts one, `spawn`.
 */
const delegateActions = new Map<string, string>([
  ["codex.collaboration/resume_agent", "resume"],
  ["codex.collaboration/send_input", "message"],
  ["codex.collaboration/wait", "wait"],
  ["codex.collaboration/close_agent", "stop"],
  ["claude/TaskOutput", "output"],
  ["claude/TaskStop", "stop"],
  ["copilot/read_agent", "output"],
  ["copilot/write_agent", "message"],
  ["acp/get_command_or_subagent_output", "output"],
  ["acp/wait_commands_or_subagents", "wait"],
]);

const toolKinds = new Map<string, ToolStepKind>(
  (
    [
      [
        "command",
        [
          "codex/shell",
          "codex/shell_command",
          "codex/exec_command",
          "functions/shell",
          "functions/shell_command",
          "functions/exec_command",
          "functions/write_stdin",
          "claude/Bash",
          "claude/PowerShell",
          "claude/Monitor",
          "cursor/shell",
          "cursor/run_terminal_cmd",
          "pi/bash",
          "pi/powershell",
          "opencode/bash",
          "antigravity/run_command",
          "muse/bash",
          "muse/shell",
          "muse/run_command",
          "copilot/bash",
          "copilot/powershell",
          "copilot/read_bash",
          "copilot/read_powershell",
          "copilot/stop_bash",
          "copilot/stop_powershell",
          "copilot/write_bash",
          "copilot/write_powershell",
          "acp/execute",
          "acp/bash",
          "acp/shell",
          "acp/run_command",
          "acp/run_shell_command",
        ],
      ],
      [
        "read",
        [
          "codex/view_image",
          "claude/Read",
          "cursor/read",
          "cursor/read_file",
          "pi/read",
          "opencode/read",
          "antigravity/view_file",
          "antigravity/read_file",
          "antigravity/view_file_outline",
          "antigravity/view_code_item",
          "copilot/view",
          "muse/read",
          "muse/read_file",
          "acp/read",
          "acp/read_file",
          "acp/view_file",
        ],
      ],
      [
        "search",
        [
          "claude/Grep",
          "cursor/grep",
          "cursor/grep_search",
          "cursor/file_search",
          "pi/grep",
          "pi/search",
          "opencode/grep",
          "antigravity/grep_search",
          "copilot/grep",
          "copilot/lexical_code_search",
          "copilot/rg",
          "copilot/semantic_code_search",
          "muse/grep",
          "muse/search",
          "muse/search_files",
          "acp/search",
          "acp/grep",
          "acp/search_files",
        ],
      ],
      [
        "list",
        [
          "claude/Glob",
          "claude/LS",
          "cursor/glob",
          "cursor/ls",
          "cursor/list_dir",
          "pi/find",
          "pi/glob",
          "pi/ls",
          "opencode/glob",
          "opencode/list",
          "antigravity/list_dir",
          "antigravity/find_by_name",
          "copilot/glob",
          "muse/glob",
          "muse/find",
          "muse/ls",
          "acp/glob",
          "acp/list_dir",
        ],
      ],
      [
        "edit",
        [
          "codex/apply_patch",
          "functions/apply_patch",
          "claude/Edit",
          "claude/MultiEdit",
          "claude/Write",
          "claude/NotebookEdit",
          "cursor/edit",
          "cursor/edit_file",
          "cursor/write",
          "cursor/write_file",
          "pi/edit",
          "pi/write",
          "opencode/edit",
          "opencode/write",
          "opencode/patch",
          "opencode/multiedit",
          "antigravity/write_to_file",
          "antigravity/write_file",
          "antigravity/edit_file",
          "antigravity/replace_file_content",
          "antigravity/multi_replace_file_content",
          "copilot/apply_patch",
          "copilot/create",
          "copilot/edit",
          "copilot/str_replace",
          "copilot/write",
          "muse/edit",
          "muse/edit_file",
          "muse/str_replace",
          "muse/write",
          "muse/write_file",
          "acp/edit",
          "acp/edit_file",
          "acp/write_file",
          "acp/str_replace_editor",
          "acp/delete",
          "acp/move",
        ],
      ],
      [
        "web-search",
        [
          "codex/web_search",
          "claude/WebSearch",
          "cursor/web_search",
          "pi/web_search",
          "opencode/websearch",
          "antigravity/search_web",
          "copilot/web_search",
          "muse/web_search",
          "acp/search_web",
          "acp/web_search",
        ],
      ],
      [
        "web-page",
        [
          "claude/WebFetch",
          "pi/web_fetch",
          "opencode/webfetch",
          "antigravity/read_url_content",
          "copilot/web_fetch",
          "muse/web_fetch",
          "acp/fetch",
          "acp/fetch_url",
          "acp/web_fetch",
        ],
      ],
      [
        "plan",
        [
          "codex/update_plan",
          "codex.dynamic/update_plan",
          "acp/update_plan",
          "copilot/update_plan",
          "muse/update_plan",
          "cursor/updateTodos",
          "cursor/readTodos",
          "claude/TodoWrite",
          "claude/TaskCreate",
          "claude/TaskUpdate",
          "claude/TaskList",
          "claude/TaskGet",
          "claude/EnterPlanMode",
          "claude/ExitPlanMode",
          "opencode/todowrite",
          "opencode/todoread",
        ],
      ],
      [
        "delegate",
        [
          "codex.collaboration/spawn_agent",
          "codex.collaboration/resume_agent",
          "codex.collaboration/send_input",
          "codex.collaboration/wait",
          "codex.collaboration/close_agent",
          "claude/Task",
          "claude/Agent",
          "claude/TaskOutput",
          "claude/TaskStop",
          "copilot/read_agent",
          "copilot/task",
          "copilot/write_agent",
          "opencode/task",
          "muse/task",
          "acp/task",
          "acp/spawn_subagent",
          "acp/get_command_or_subagent_output",
          "acp/wait_commands_or_subagents",
        ],
      ],
    ] as const
  ).flatMap(([kind, names]) => names.map((name) => [name, kind] as const)),
);
