/**
 * The links and commands that add Opensteer to an agent, built here from the address and never
 * read from anywhere else: a command a person pastes into their terminal is Opensteer's own.
 */

/** Opens Claude's "add custom connector" dialog with Opensteer filled in. */
export function claudeConnectorLink(address: string): string {
  const query = new URLSearchParams({
    modal: "add-custom-connector",
    connectorName: "Opensteer",
    connectorUrl: httpAddress(address),
  });
  return `https://claude.ai/customize/connectors?${query}`;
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
    default:
      return null;
  }
}

/** The address as an http(s) URL; anything else is refused. */
function httpAddress(address: string): string {
  const url = new URL(address);
  if (url.protocol !== "https:" && url.protocol !== "http:")
    throw new TypeError("An agent address is an http or https URL.");
  return url.href;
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
