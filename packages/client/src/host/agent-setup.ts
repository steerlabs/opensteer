/**
 * The links and commands that add Opensteer to an agent, built here from the address and never
 * read from anywhere else: a command a person pastes into their terminal is Opensteer's own.
 */

/** The two service origins used by the picker and by the sign-in destination check. */
export const agentServiceOrigins = {
  claude: "https://claude.ai",
  chatgpt: "https://chatgpt.com",
} as const;

export const connectAgentsLabel = "Connect Claude or ChatGPT";

/** A coding tool’s sign-in and connecting the corresponding chat service are separate choices. */
export function agentSignInLink(driver: string, connected: readonly (string | null)[]) {
  if (driver !== "codex" && driver !== "claude") return null;
  if (connected.includes(driver === "codex" ? "openai" : "anthropic")) return null;
  const service = driver === "codex" ? "ChatGPT" : "Claude";
  return {
    agent: driver === "codex" ? "chatgpt" : "claude",
    service,
    label: `Connect ${service}`,
  } as const;
}

/** Opens Claude's "add custom connector" dialog with Opensteer filled in. */
export function claudeConnectorLink(address: string): string {
  const query = new URLSearchParams({
    modal: "add-custom-connector",
    connectorName: "Opensteer",
    connectorUrl: httpAddress(address),
  });
  return `${agentServiceOrigins.claude}/customize/connectors?${query}`;
}

/** Adds Opensteer to Claude Code for every project of the person running it. */
export function claudeCodeAddCommand(address: string): string {
  return `claude mcp add --transport http opensteer ${shellWord(address)} --scope user`;
}

export function codexAddCommand(address: string): string {
  return `codex mcp add opensteer --url ${shellWord(address)}`;
}

/** Asks Cursor to install Opensteer as an MCP server. */
export function cursorInstallLink(address: string): string {
  const config = base64(JSON.stringify({ url: httpAddress(address) }));
  return `cursor://anysphere.cursor-deeplink/mcp/install?${new URLSearchParams({ name: "opensteer", config })}`;
}

/** Adds Opensteer to Gemini CLI for every project of the person running it. */
export function geminiAddCommand(address: string): string {
  return `gemini mcp add --transport http --scope user opensteer ${shellWord(address)}`;
}

/** Adds Opensteer to VS Code's MCP servers for its Copilot agent. */
export function vscodeAddCommand(address: string): string {
  const server = JSON.stringify({
    name: "opensteer",
    type: "http",
    url: httpAddress(address).replaceAll("'", "%27"),
  });
  return `code --add-mcp ${quoted(server)}`;
}

export function openCodeAddCommand(address: string): string {
  return `opencode mcp add opensteer --url ${quotedAddress(address)}`;
}

export function devinAddCommand(address: string): string {
  return `devin mcp add -s user opensteer ${shellWord(address)}`;
}

/** Adds Opensteer to the agents the person picks, with the `add-mcp` installer. */
export function addMcpCommand(address: string): string {
  return `npx add-mcp ${quotedAddress(address)} --name opensteer -g`;
}

/** What a person pastes into an agent that can change its own settings. */
export function setupPrompt(address: string): string {
  return `Add the Opensteer MCP server at ${httpAddress(address)} (Streamable HTTP, OAuth). If you don’t support OAuth sign-in, ask me for an access token instead (using a secret prompt if you have one). Once it’s connected (let me know if I need a new thread first), use Opensteer to tell me what you can do.`;
}

/** The first thing to ask a newly connected agent. */
export const tryItPrompt =
  "Use Opensteer: check what you can use, then suggest three things you could do for me.";

/**
 * How an agent that can't sign in uses an access token: a config file entry, a prompt for a
 * chat-configured agent, an installer command, or the two values on their own. The token is
 * quoted as it was made: only the characters `connection.token.create` returns.
 */
export function accessTokenSetup(
  address: string,
  token: string,
): {
  readonly prompt: string;
  readonly json: string;
  readonly command: string;
  readonly raw: string;
} {
  if (!/^ost_mcp_[A-Za-z0-9_-]{43}$/u.test(token)) throw new TypeError("Not an access token.");
  const url = httpAddress(address);
  const header = `Bearer ${token}`;
  return {
    prompt: `Add the Opensteer MCP server at ${url} (Streamable HTTP) with header Authorization: ${header}. Once it’s connected (let me know if I need a new thread first), use Opensteer to tell me what you can do.`,
    json: JSON.stringify(
      { mcpServers: { opensteer: { url, headers: { Authorization: header } } } },
      null,
      2,
    ),
    command: `npx add-mcp ${quotedAddress(url)} --name opensteer --header ${quoted(`Authorization: ${header}`)} -g`,
    raw: token,
  };
}

/** What one add-an-agent guide offers to copy or open, beside its written steps. */
export type ExternalAgentSetup =
  /** A web page that opens the agent's own form, filled in. */
  | { readonly kind: "link"; readonly value: string }
  /** A link that opens an app installed on this device. */
  | { readonly kind: "app-link"; readonly value: string }
  /** A command to paste into a terminal. */
  | { readonly kind: "command"; readonly value: string };

/** The setup for a guide at `address`, or null for one added by its written steps alone. */
export function externalAgentSetup(guideId: string, address: string): ExternalAgentSetup | null {
  switch (guideId) {
    case "claude":
      return { kind: "link", value: claudeConnectorLink(address) };
    case "claude-code":
      return { kind: "command", value: claudeCodeAddCommand(address) };
    case "codex":
      return { kind: "command", value: codexAddCommand(address) };
    case "cursor":
      return { kind: "app-link", value: cursorInstallLink(address) };
    case "vscode":
      return { kind: "command", value: vscodeAddCommand(address) };
    case "gemini-cli":
      return { kind: "command", value: geminiAddCommand(address) };
    case "opencode":
      return { kind: "command", value: openCodeAddCommand(address) };
    case "devin-local":
      return { kind: "command", value: devinAddCommand(address) };
    default:
      return null;
  }
}

/**
 * The agents Connect an agent offers as tiles, in order. `reach: "internet"` marks agents that
 * connect from their maker's servers and so can't use a private-network or loopback address.
 * "more" opens `moreAgents`.
 */
export const connectTiles = [
  { id: "claude", name: "Claude", reach: "internet" },
  { id: "chatgpt", name: "ChatGPT", reach: "internet" },
  { id: "claude-code", name: "Claude Code", reach: "any" },
  { id: "codex", name: "Codex", reach: "any" },
  { id: "cursor", name: "Cursor", reach: "any" },
  { id: "vscode", name: "VS Code", reach: "any" },
  { id: "gemini-cli", name: "Gemini CLI", reach: "any" },
  { id: "grok", name: "Grok", reach: "internet" },
  { id: "opencode", name: "OpenCode", reach: "any" },
  { id: "zed", name: "Zed", reach: "any" },
  { id: "devin-local", name: "Devin", reach: "any" },
  { id: "more", name: "Other", reach: "any" },
] as const satisfies readonly ConnectAgent[];

/** The agents behind the Other tile. "other" is any MCP client, named by no directory entry. */
export const moreAgents = [
  { id: "perplexity", name: "Perplexity", reach: "internet" },
  { id: "mistral", name: "Mistral Le Chat", reach: "internet" },
  { id: "other", name: "Any MCP client", reach: "any" },
] as const satisfies readonly ConnectAgent[];

export interface ConnectAgent {
  readonly id: string;
  readonly name: string;
  readonly reach: "internet" | "any";
}

/** One agent a setup card can be shown for: a tile, or an entry behind Other. */
export type ConnectAgentId =
  Exclude<(typeof connectTiles)[number]["id"], "more"> | (typeof moreAgents)[number]["id"];

/** The agent a tile or deep link names, or null for one Connect doesn't offer. */
export function connectAgent(id: string): ConnectAgent | null {
  if (id === "more") return null;
  return [...connectTiles, ...moreAgents].find((entry) => entry.id === id) ?? null;
}

/** The one thing a setup card's first step offers. */
export type SetupAction =
  /** Opens the agent's own page with Opensteer filled in. */
  | { readonly kind: "link"; readonly label: string; readonly href: string }
  /** A command to copy into a terminal. */
  | { readonly kind: "command"; readonly value: string }
  /** The address to copy, with the agent's own page to paste it into when there is one. */
  | {
      readonly kind: "address";
      readonly value: string;
      readonly open?: { readonly label: string; readonly href: string };
    }
  /** An app link: opened where the app can be, copied where it can't. */
  | { readonly kind: "app-link"; readonly label: string; readonly value: string };

export const chatgptSetup = {
  plans: "Works on the web with ChatGPT Business, Enterprise and Edu.",
  otherPlans: "On other plans it depends on ChatGPT. If you don't find it there, use ",
  account: " with a ChatGPT plan that includes it.",
  afterCopy: "Then, in ChatGPT:",
  warning:
    "ChatGPT shows its own risk warning; read it. On Opensteer's next page you choose what ChatGPT may use here.",
};

export interface SetupCard {
  readonly action: SetupAction;
  /** What to do inside the agent. */
  readonly steps: readonly string[];
  /** A rarer case, behind a disclosure: its question, then its answer. */
  readonly note: { readonly summary: string; readonly body: string } | null;
  /** Whether the card offers an access token for an agent that can't sign in. */
  readonly tokenFallback: boolean;
  /** Whether to tell the Home to expect a sign-in when starting the connection. */
  readonly expectsSignIn: boolean;
}

/** How to connect one agent at the address this Home offers. */
export function setupCard(id: ConnectAgentId, address: string): SetupCard {
  const card = (
    action: SetupAction,
    steps: string | readonly string[],
    note: SetupCard["note"] = null,
  ): SetupCard => ({
    action,
    steps: typeof steps === "string" ? [steps] : steps,
    note,
    tokenFallback: id === "other",
    expectsSignIn: id !== "other",
  });
  const url = httpAddress(address);
  switch (id) {
    case "claude":
      return card(
        { kind: "link", label: "Open Claude", href: claudeConnectorLink(url) },
        "Click Add, then Connect.",
        {
          summary: "Team or Enterprise?",
          body: "An Owner adds it first in Organization settings → Connectors. Free plans allow one custom connector.",
        },
      );
    case "chatgpt":
      return card(
        {
          kind: "address",
          value: url,
          open: {
            label: "Open ChatGPT",
            href: `${agentServiceOrigins.chatgpt}/plugins`,
          },
        },
        [
          "In Plugins, choose +, then Add custom MCP server.",
          "Name it Opensteer. Under Server URL, paste the address you copied.",
          "Choose OAuth. Read the warning and tick the box if you agree.",
          "Choose Create as a plugin, then Install plugin and Connect.",
        ],
        {
          summary: "Can't find it?",
          body: "An admin allows Create plugins with MCPs in Workspace settings → Permissions & roles.",
        },
      );
    case "claude-code":
      return card(
        { kind: "command", value: claudeCodeAddCommand(url) },
        "Then open /mcp in Claude Code to sign in.",
      );
    case "codex":
      return card(
        { kind: "command", value: codexAddCommand(url) },
        "Then run codex mcp login opensteer.",
        {
          summary: "Using the ChatGPT desktop app?",
          body: "Open Settings → MCP servers → Add server, and choose Streamable HTTP.",
        },
      );
    case "cursor":
      return card(
        { kind: "app-link", label: "Add to Cursor", value: cursorInstallLink(url) },
        "Then sign in under Customize → MCPs.",
      );
    case "vscode":
      return card({ kind: "command", value: vscodeAddCommand(url) }, "Sign in when Copilot asks.");
    case "gemini-cli":
      return card(
        { kind: "command", value: geminiAddCommand(url) },
        "Then run /mcp auth opensteer in Gemini CLI.",
      );
    case "grok":
      return card(
        {
          kind: "address",
          value: url,
          open: { label: "Open Grok", href: "https://grok.com/connectors" },
        },
        "Choose New Connector → Custom, paste the address, and sign in.",
        {
          summary: "Business or Enterprise?",
          body: "A team admin adds it first in console.x.ai under Grok Business → Connectors.",
        },
      );
    case "opencode":
      return card(
        { kind: "command", value: openCodeAddCommand(url) },
        "Then run opencode mcp auth opensteer.",
      );
    case "zed":
      return card(
        { kind: "address", value: url },
        "In Zed, open Settings → AI → MCP Servers → Add Remote Server, and paste it.",
      );
    case "devin-local":
      return card(
        { kind: "command", value: devinAddCommand(url) },
        "Then run devin mcp login opensteer.",
      );
    case "perplexity":
      return card(
        { kind: "address", value: url },
        "In Plugins, choose Add custom → Add MCP connector → Remote, paste it, and set Authentication to OAuth.",
        {
          summary: "Enterprise?",
          body: "An admin turns on Allow members to add custom connectors in Organization settings → Connectors.",
        },
      );
    case "mistral":
      return card(
        { kind: "address", value: url },
        "Open Connectors → Add Connector → Custom MCP Connector, paste it as Server URL, and sign in.",
      );
    case "other":
      return card({ kind: "address", value: url }, "Add a remote MCP server and choose OAuth.", {
        summary: "No OAuth?",
        body: "Use an access token instead.",
      });
  }
}

/** The address as an http(s) URL; anything else is refused. */
function httpAddress(address: string): string {
  const url = new URL(address);
  if (url.protocol !== "https:" && url.protocol !== "http:")
    throw new TypeError("An agent address is an http or https URL.");
  return url.href;
}

/** An address as one single-quoted shell word, with no quote left inside it. */
function quotedAddress(address: string): string {
  return quoted(httpAddress(address).replaceAll("'", "%27"));
}

/** Any text as one single-quoted shell word. */
function quoted(text: string): string {
  return `'${text.replaceAll("'", `'\\''`)}'`;
}

/**
 * An address as one shell word: as written when every character is literal to a shell, else in
 * single quotes.
 */
function shellWord(address: string): string {
  const href = httpAddress(address);
  // `URL.href` percent-encodes spaces and quotes, so `'` only needs encoding for the quoted form.
  return /^[A-Za-z0-9:/._~%+@=,-]+$/u.test(href) ? href : `'${href.replaceAll("'", "%27")}'`;
}

const base64Alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
/** Standard base64 of UTF-8 text, without Node or `btoa`, so every app builds the same link. */
function base64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let output = "";
  for (let index = 0; index < bytes.length; index += 3) {
    const a = bytes[index]!,
      b = bytes[index + 1],
      c = bytes[index + 2];
    const chunk = (a << 16) | ((b ?? 0) << 8) | (c ?? 0);
    output += base64Alphabet[(chunk >> 18) & 63]! + base64Alphabet[(chunk >> 12) & 63]!;
    output += b === undefined ? "=" : base64Alphabet[(chunk >> 6) & 63]!;
    output += c === undefined ? "=" : base64Alphabet[chunk & 63]!;
  }
  return output;
}
