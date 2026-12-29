import { pageCookieMethods, profileCookieMethods } from "./cdp-context.js";
import { isExtensionUrl } from "./connection-extension-isolation.js";
import {
  standardCdpPageMethods,
  standardCdpRootTargetMethods,
} from "./standard-cdp-page-methods.js";

/**
 * CDP commands refused before any effect, by who sends them.
 *
 * Work done under a connected agent's authority never uses the clipboard in the browser and never
 * changes a browser permission: neither the clipboard nor the person's camera, microphone or
 * location is in any grant. Whether work is a connection's is decided by the one authority rule
 * when its attachment is made; this module only refuses what follows from that fact.
 *
 * Nobody grants a page a clipboard permission through CDP, the person's own agents included: a
 * grant lasts for the browser context, so it would later serve a connected agent's page script.
 */
export const connectionClipboardRefusal =
  "The clipboard is not available to a connected agent. Use Input.insertText to enter text.";

export const connectionPermissionRefusal =
  "Browser permissions cannot be changed by a connected agent.";

export const clipboardPermissionRefusal =
  "Clipboard permissions cannot be granted to a page. Paste with a key chord, or use Input.insertText to enter text.";

export const extensionManagementRefusal =
  "Installing or removing browser extensions requires Full access. Install or remove it yourself from the browser toolbar, or give this task Full access.";

const extensionMutationMethods = new Set(["Extensions.loadUnpacked", "Extensions.uninstall"]);
const pageCloseMethods = new Set(["Page.close"]);

/** Whether a CDP command, or one nested in its `Target.sendMessageToTarget`, is one of these. */
function sendsMethod(
  methods: ReadonlySet<string>,
  method: string,
  parameters: Parameters | undefined,
  depth = 0,
): boolean {
  if (methods.has(method)) return true;
  if (method !== "Target.sendMessageToTarget") return false;
  const nested = decodeNestedCdpMessage(parameters?.message);
  if (!nested || depth >= maximumNesting) return false;
  return sendsMethod(methods, nested.method, nested.params, depth + 1);
}

/** Whether a CDP command (or a nested `Target.sendMessageToTarget`) persists or removes extensions. */
export function isExtensionMutationCommand(
  method: string,
  parameters: Parameters | undefined,
): boolean {
  return sendsMethod(extensionMutationMethods, method, parameters);
}

/** Whether a CDP command (or a nested `Target.sendMessageToTarget`) closes the page it is sent to. */
export function isPageCloseCommand(method: string, parameters: Parameters | undefined): boolean {
  return sendsMethod(pageCloseMethods, method, parameters);
}

/** Editing commands that read the clipboard or write it, as Blink names them (any case). */
const clipboardEditingCommands = new Set([
  "copy",
  "cut",
  "paste",
  "pasteandmatchstyle",
  // Reads the X11 primary selection, a second clipboard, on Linux.
  "pasteglobalselection",
]);

const alt = 1;
const control = 2;
const meta = 4;
const shift = 8;

/**
 * Chords that become a clipboard command without one being stated: the macOS editing commands
 * the router infers (Meta), and Blink's own key bindings on Linux and Windows (Control, Insert
 * and Delete), which Chromium applies in the page without any command.
 */
const clipboardChords: ReadonlyMap<number, ReadonlySet<string>> = new Map([
  [meta, new Set(["KeyC", "KeyX", "KeyV"])],
  [control, new Set(["KeyC", "KeyX", "KeyV", "Insert"])],
  [control | shift, new Set(["KeyV"])],
  [shift, new Set(["Insert", "Delete"])],
]);

const windowsKeyCodes: ReadonlyMap<number, string> = new Map([
  [67, "KeyC"],
  [86, "KeyV"],
  [88, "KeyX"],
  [45, "Insert"],
  [46, "Delete"],
]);

type Parameters = Readonly<Record<string, unknown>>;

/** Blink reads `windowsVirtualKeyCode`; the router reads `code` and `key`. Each one counts. */
function chordKeys(parameters: Parameters): string[] {
  const keys: string[] = [];
  for (const candidate of [parameters.code, parameters.key]) {
    if (typeof candidate !== "string") continue;
    keys.push(/^[a-z]$/iu.test(candidate) ? `Key${candidate.toUpperCase()}` : candidate);
  }
  const windowsCode = parameters.windowsVirtualKeyCode;
  if (typeof windowsCode === "number") {
    const key = windowsKeyCodes.get(windowsCode);
    if (key) keys.push(key);
  }
  return keys;
}

function clipboardKeyEvent(parameters: Parameters): boolean {
  const { commands } = parameters;
  if (Array.isArray(commands))
    for (const command of commands)
      if (
        typeof command === "string" &&
        clipboardEditingCommands.has(command.replace(/:$/u, "").toLowerCase())
      )
        return true;
  if (parameters.type !== "keyDown" && parameters.type !== "rawKeyDown") return false;
  const modifiers =
    typeof parameters.modifiers === "number"
      ? parameters.modifiers & (alt | control | meta | shift)
      : 0;
  const keys = clipboardChords.get(modifiers);
  return keys !== undefined && chordKeys(parameters).some((key) => keys.has(key));
}

const permissionMethods = new Set([
  "Browser.grantPermissions",
  "Browser.setPermission",
  "Browser.resetPermissions",
]);
const clipboardPermissionTypes = new Set(["clipboardReadWrite", "clipboardSanitizedWrite"]);
const clipboardPermissionNames = new Set(["clipboard-read", "clipboard-write"]);

/** A grant of a clipboard permission: anything but a clipboard permission set to denied. */
function clipboardPermissionGrant(method: string, parameters: Parameters): boolean {
  if (method === "Browser.grantPermissions")
    return (
      Array.isArray(parameters.permissions) &&
      parameters.permissions.some(
        (permission) => typeof permission === "string" && clipboardPermissionTypes.has(permission),
      )
    );
  if (method === "Browser.setPermission") {
    const descriptor = parameters.permission;
    return (
      typeof descriptor === "object" &&
      descriptor !== null &&
      clipboardPermissionNames.has(String((descriptor as { name?: unknown }).name)) &&
      parameters.setting !== "denied"
    );
  }
  return false;
}

/** How deep `Target.sendMessageToTarget` may nest before a command is refused unread. */
const maximumNesting = 8;

export const invalidNestedMessageRefusal = "Invalid nested CDP message.";
export const nestedTooDeepRefusal = `CDP messages may be nested at most ${maximumNesting} deep.`;

/** One nested CDP command, as the one decoder reads it. */
export interface NestedCdpMessage {
  readonly id: unknown;
  readonly method: string;
  readonly params: Parameters | undefined;
}

function plainObject(value: unknown): value is Parameters {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The one decoder of a `Target.sendMessageToTarget` message, used by every guard and by the
 * router: a JSON string holding an object with a string `method` and, if any, object `params`.
 * Anything else is not valid CDP and is refused; nothing is ever coerced into a string, so two
 * layers can never read the same bytes differently.
 */
export function decodeNestedCdpMessage(message: unknown): NestedCdpMessage | undefined {
  if (typeof message !== "string") return undefined;
  let nested: unknown;
  try {
    nested = JSON.parse(message);
  } catch {
    return undefined;
  }
  if (!plainObject(nested) || typeof nested.method !== "string") return undefined;
  if (nested.params !== undefined && !plainObject(nested.params)) return undefined;
  return { id: nested.id, method: nested.method, params: nested.params as Parameters | undefined };
}

/**
 * The sentence that refuses this command for its sender, or undefined when it may be sent.
 * `connection` is whether the command is sent under a connection's authority. A nested
 * `Target.sendMessageToTarget` message is read as the command it carries.
 */
export function cdpCommandRefusal(
  method: string,
  parameters: Parameters | undefined,
  connection: boolean,
  depth = 0,
): string | undefined {
  const values = parameters ?? {};
  if (connection && permissionMethods.has(method)) return connectionPermissionRefusal;
  if (
    connection &&
    (method === "Page.navigate" || method === "Target.createTarget") &&
    typeof values.url === "string" &&
    isExtensionUrl(values.url)
  )
    return "CDP navigation is limited to HTTP and HTTPS URLs without embedded credentials.";
  if (clipboardPermissionGrant(method, values)) return clipboardPermissionRefusal;
  if (method === "Input.dispatchKeyEvent")
    return connection && clipboardKeyEvent(values) ? connectionClipboardRefusal : undefined;
  if (method !== "Target.sendMessageToTarget") return undefined;
  const nested = decodeNestedCdpMessage(values.message);
  if (!nested) return invalidNestedMessageRefusal;
  if (depth >= maximumNesting) return nestedTooDeepRefusal;
  return cdpCommandRefusal(nested.method, nested.params, connection, depth + 1);
}

function listedAtRoot(method: string, standard: boolean): boolean {
  if (!standard && method === "Target.attachToBrowserTarget") return false;
  return method === "Browser.getVersion" || standardCdpRootTargetMethods.has(method);
}

export function connectionMethodRefusal(method: string, onPage: boolean, standard = true): string {
  if (onPage && listedAtRoot(method, standard))
    return `${method} works on the browser connection, not on a page.`;
  if (!onPage && standardCdpPageMethods.has(method))
    return `${method} works on a page, not on the browser connection.`;
  return `${method} is not available in this browser.`;
}

/**
 * Opensteer's own methods a connection's work may send, each with its own admission (tab binding,
 * file staging, saved login and card fills), and only at the top level.
 */
const connectionOpensteerMethods: ReadonlySet<string> = new Set([
  "Opensteer.listTabs",
  "Opensteer.resumeTab",
  "Opensteer.stageFile",
  "Opensteer.fillLogin",
  "Opensteer.fillCard",
]);

export const connectionNestedAutoAttachRefusal =
  "A connected agent sends Target.setAutoAttach to the page itself, not inside Target.sendMessageToTarget.";

/**
 * Work under a connection's authority may send only what a standard `browser_connect` client may:
 * the standard root list and the standard page list, plus Opensteer's own listed methods at the
 * top level, which keep their own admission. A nested `Target.sendMessageToTarget` message is
 * read as the page command it carries; a nested auto-attach is refused, since its children could
 * not be limited before they attach.
 */
export function connectionCdpRefusal(
  method: string,
  parameters: Parameters | undefined,
  onPage: boolean,
  depth = 0,
): string | undefined {
  if (method.startsWith("Opensteer."))
    return depth === 0 && connectionOpensteerMethods.has(method)
      ? undefined
      : connectionMethodRefusal(method, onPage, false);
  const listed = onPage ? standardCdpPageMethods.has(method) : listedAtRoot(method, false);
  if (!listed) return connectionMethodRefusal(method, onPage, false);
  if (method === "Target.setAutoAttach" && depth > 0) return connectionNestedAutoAttachRefusal;
  if (method !== "Target.sendMessageToTarget") return undefined;
  const nested = decodeNestedCdpMessage(parameters?.message);
  if (!nested) return invalidNestedMessageRefusal;
  if (depth >= maximumNesting) return nestedTooDeepRefusal;
  return connectionCdpRefusal(nested.method, nested.params, true, depth + 1);
}

/** The only children a connection's auto-attach reaches: frames in other processes and workers. */
const connectionChildTypes = ["iframe", "worker"] as const;

/** Whether a CDP target filter (first matching entry decides) admits a target type. */
function filterAdmits(filter: unknown, type: string): boolean {
  if (!Array.isArray(filter)) return true;
  for (const entry of filter) {
    if (typeof entry !== "object" || entry === null) continue;
    const { type: entryType, exclude } = entry as { type?: unknown; exclude?: unknown };
    if (entryType === undefined || entryType === type) return exclude !== true;
  }
  return false;
}

/**
 * A connection's page auto-attach as the browser receives it: limited at the physical attachment
 * to the iframes and dedicated workers the request asked for, and never paused at start.
 */
export function connectionAutoAttachParameters(parameters: Parameters | undefined): Parameters {
  const requested = parameters?.filter;
  return {
    ...parameters,
    waitForDebuggerOnStart: false,
    filter: [
      ...connectionChildTypes
        .filter((type) => filterAdmits(requested, type))
        .map((type) => ({ type })),
      { exclude: true },
    ],
  };
}

export const connectionNestedCookiesRefusal =
  "A connected agent sends cookie commands to the browser or the page itself, not inside Target.sendMessageToTarget.";

/** Whether a command reads or changes a profile's cookies. */
export function usesCookies(method: string): boolean {
  return profileCookieMethods.has(method) || pageCookieMethods.has(method);
}

/** Whether a `Target.sendMessageToTarget` carries a cookie command at any depth. */
export function nestsCookies(method: string, parameters: Parameters | undefined): boolean {
  return (
    method === "Target.sendMessageToTarget" &&
    (sendsMethod(profileCookieMethods, method, parameters) ||
      sendsMethod(pageCookieMethods, method, parameters))
  );
}

/** Whether a `Target.sendMessageToTarget` carries an auto-attach at any depth. */
export function nestsAutoAttach(
  method: string,
  parameters: Parameters | undefined,
  depth = 0,
): boolean {
  if (method === "Target.setAutoAttach") return depth > 0;
  if (method !== "Target.sendMessageToTarget") return false;
  const nested = decodeNestedCdpMessage(parameters?.message);
  // A message the decoder refuses is refused whole, by cdpCommandRefusal, before this reads it.
  if (!nested || depth >= maximumNesting) return false;
  return nestsAutoAttach(nested.method, nested.params, depth + 1);
}
