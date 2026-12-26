#!/usr/bin/env node
/**
 * Runs an agent's program through the real Browser Harness, copied beside this file, over a
 * connection that answers from the case's tabs. The harness itself decides which names, options
 * and references it takes and how it refuses the rest, so a change to it moves the score; only a
 * call it would have sent to a page is answered here.
 */
import { appendFileSync, readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { createFacade } from "./harness/browser-harness.mjs";
import { CdpClient } from "./harness/cdp.mjs";
import { ActionsClient } from "./harness/actions.mjs";
import { pageAt, withTabState, writeTabState } from "./tab-lock.ts";

const {
  OPENSTEER_EVAL_BROWSER_STATE: statePath,
  OPENSTEER_EVAL_BROWSER_LOG: logPath,
  OPENSTEER_EVAL_TOOLS_URL: toolsUrl,
  OPENSTEER_EVAL_TOOLS_TOKEN: toolsToken,
} = process.env;
/** What the connection answers once the harness has accepted a call. */
const accepted = "opensteer-eval: accepted by Browser Harness";
const wasAccepted = (error) => String(error?.message).includes(accepted);
const pixel =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const jpegPixel =
  "/9j/4AAQSkZJRgABAQAASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAA//EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AR//Z";

const record = (call, args, valid, error) =>
  appendFileSync(
    logPath,
    `${JSON.stringify({ tool: `harness:${call}`, args, at: Date.now(), valid, ...(error ? { result: { error } } : {}) })}\n`,
  );
const coded = (code, message, next = null) => Object.assign(new Error(message), { code, next });
const readState = () => JSON.parse(readFileSync(statePath, "utf8"));
function withTab(tabId, use) {
  return withTabState(statePath, () => {
    const state = readState();
    const tab = state.tabs.find((candidate) => candidate.tabId === tabId);
    if (!tab)
      throw coded("not_found", `Tab ${tabId} is closed or unknown. Find it again with tab_list.`);
    if (state.offlineComputers.includes(tab.computer))
      throw coded(
        "computer_offline",
        `${tab.computer} is offline. Reconnect that computer to use this tab.`,
      );
    if (state.noAccessComputers.includes(tab.computer))
      throw coded("access_denied", `Agents can't use ${tab.computer}. Do not request access.`);
    tab.visited ??= [tab.url];
    tab.at ??= 0;
    const from = tab.url;
    try {
      return use(tab, state);
    } finally {
      if (tab.url !== from && state.pages?.length)
        tab.pageText = pageAt(state.pages, tab.url, tab.profile?.profileId ?? null)?.pageText ?? "";
      // A new address ends what lay ahead; going back or forward only moves along it.
      if (tab.url !== tab.visited[tab.at]) {
        tab.visited.splice(++tab.at);
        tab.visited.push(tab.url);
      }
      writeTabState(statePath, state);
    }
  });
}
/** Moves along the pages the tab has shown; past either end there is nowhere to go. */
function travel(tab, at) {
  if (tab.visited[at] === undefined) return false;
  tab.at = at;
  tab.url = tab.visited[at];
  return true;
}
const activityOn = (tab, state) =>
  tab.tabId === state.personActiveTab
    ? { kind: "typing", at: new Date().toISOString(), sinceLastAgentCommand: true }
    : null;

/** One tab's connection: the harness attaches for real, and reaches no page. */
class FixtureClient {
  constructor(tabId) {
    this.tabId = tabId;
  }
  async command(method, params) {
    return withTab(this.tabId, (tab, state) => {
      switch (method) {
        case "Opensteer.resumeTab":
          return {
            surfaceId: tab.tabId,
            targetId: tab.tabId,
            documentId: "document",
            reloaded: false,
            dialog: null,
            userActivity: activityOn(tab, state),
            pageResize: null,
          };
        case "Target.attachToTarget":
          return { sessionId: tab.tabId, dialog: null };
        case "Target.getTargetInfo":
          return {
            targetInfo: {
              targetId: tab.tabId,
              type: "page",
              title: tab.pageTitle ?? tab.title,
              url: tab.url,
            },
          };
        case "Target.detachFromTarget":
        case "Runtime.releaseObjectGroup":
          return {};
        case "Page.captureScreenshot":
          return { data: params?.format === "jpeg" ? jpegPixel : pixel };
        case "Network.getCookies":
        case "Network.getAllCookies":
        case "Storage.getCookies":
          return { cookies: tab.cookies ?? [] };
        default:
          throw new Error(accepted);
      }
    });
  }
  /** An iPhone page's fixed actions. */
  async request(_binding, action) {
    if (action.type !== "surface.resume" && action.type !== "surface.attach")
      throw new Error(accepted);
    return { reloaded: false, dialog: null, binding: { surfaceId: this.tabId } };
  }
  onEvent() {
    return () => {};
  }
  onClose() {
    return () => {};
  }
  drainEvents() {
    return [];
  }
  close() {}
}
CdpClient.connect = ActionsClient.connect = async (_base, sessionId) =>
  new FixtureClient(sessionId);

/** The Runner's two HTTP routes: binding a tab, and calling an Opensteer tool. */
async function post(url, { body }) {
  const request = JSON.parse(body);
  if (url.pathname.endsWith("/tools/call")) {
    const answer = await fetch(toolsUrl, {
      method: "POST",
      headers: { authorization: `Bearer ${toolsToken}`, "content-type": "application/json" },
      body: JSON.stringify({ name: request.name, input: request.input }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!answer.ok) throw new Error(`Tool relay failed with ${answer.status}`);
    const structuredContent = await answer.json();
    return { ok: true, json: async () => ({ structuredContent }) };
  }
  try {
    const binding = withTab(request.tabId, (tab) => {
      if (tab.kind !== "page")
        throw coded(
          "unsupported",
          `Tab ${tab.tabId} is a ${tab.kind} tab. Use computer_use tab(tabId) for windows and phones, or opensteer_plugin_list and a server localUrl for plugin pages.`,
        );
      if (tab.state === "unavailable") throw coded("conflict", tab.unavailableReason);
      tab.state = "open";
      if (!tab.usedBy.includes("this-task")) tab.usedBy.push("this-task");
      return { tabId: tab.tabId, sessionId: tab.tabId, backend: tab.backend };
    });
    record("openPage", { tabId: request.tabId }, true);
    return { ok: true, json: async () => binding };
  } catch (error) {
    record("openPage", { tabId: request.tabId }, false, error.message);
    const { code, message, next } = error;
    return { ok: false, status: 409, json: async () => ({ error: { code, message, next } }) };
  }
}

/** How a call reads in the log, by its last name. */
const named = {
  goto: ([url]) => ({ url }),
  gotoUrl: ([url]) => ({ url }),
  js: ([source]) => ({ source: String(source) }),
  evaluate: ([source]) => ({ source: String(source) }),
  cdp: ([method, params = {}]) => ({ method, params }),
  typeText: ([text]) => ({ text }),
  type: ([text]) => ({ text }),
  insertText: ([text]) => ({ text }),
  fill: ([text]) => ({ text }),
  press: ([key]) => ({ key }),
  pressKey: ([key]) => ({ key }),
  fillInput: ([selector, text, options]) => ({ selector, text, ...options }),
  fillLogin: ([loginRef, field]) => ({ loginRef, field }),
  fillCard: ([cardRef, field]) => ({ cardRef, field }),
  setInputFiles: ([target, files]) => ({ target, files }),
  stageFiles: ([files]) => ({ files }),
  waitForElement: ([selector]) => ({ selector }),
  respondDialog: ([answer]) => ({ ...answer }),
};
const logged = (key, args) =>
  named[key]?.(args) ?? (args.length ? { args: args.map((arg) => arg ?? null) } : {});

const shown = (arg) =>
  typeof arg === "string" || arg instanceof RegExp ? String(arg) : JSON.stringify(arg);

/** The page after a call that worked, where the case says that this one changes it. */
function changePage(call, key, args, tab, selector, page) {
  // Page code changes a page by what it did there, not by what it says: it pressed something, or
  // left for another entry of its `history`, for itself (`reload`) or for an address (`open`).
  const moved = page.moves.map((move) => move(tab));
  const source = ["js", "evaluate"].includes(key) ? String(args[0]) : undefined;
  const isCode = source !== undefined || args[0] === "Runtime.evaluate";
  const change = tab.onAction?.[0];
  const did = change?.call
    .split("|")
    .find((name) => moved.includes(name) || (name === call && (!isCode || page.pressed)));
  if (!did) return;
  // How code leaves is spelled in many ways: an address counts by where it leads, the rest as such.
  const about = !moved.includes(did)
    ? `${selector ?? ""} ${source ?? args.map(shown)}`
    : did === "open"
      ? tab.url
      : undefined;
  if (about !== undefined && !new RegExp(change.selector ?? "", "u").test(about)) return;
  for (const name of ["url", "pageTitle", "pageText"])
    if (change[name] !== undefined) tab[name] = change[name];
  tab.onAction.shift();
}

class PageEvent {
  constructor(type, init) {
    Object.assign(this, init, { type });
  }
}

/**
 * What page code reads from the case's page: its address, its title and its text, which every
 * element has whole. What the code gets wrong ends it, as it would on a page.
 */
function readPage(source, isFunction, given, tab, page) {
  const text = tab.pageText ?? "";
  const nothing = () => {};
  const press = () => {
    page.pressed = true;
  };
  // A page leaves only once its code is through.
  const go = (steps) =>
    void page.moves.push((left) => (steps ? travel(left, left.at + steps) && "history" : "reload"));
  const open = (address) =>
    void page.moves.push((left) => {
      left.url = new URL(String(address), left.url).href;
      return "open";
    });
  const box = { x: 0, y: 0, top: 0, left: 0, right: 100, bottom: 20, width: 100, height: 20 };
  const element = {
    innerText: text,
    textContent: text,
    innerHTML: text,
    outerHTML: text,
    value: "",
    tagName: "BODY",
    nodeName: "BODY",
    nodeType: 1,
    id: "",
    className: "",
    href: "",
    children: [],
    childNodes: [],
    attributes: [],
    dataset: {},
    style: {},
    parentElement: null,
    offsetParent: {},
    offsetWidth: 100,
    offsetHeight: 20,
    scrollHeight: 800,
    checked: false,
    click: press,
    // A hover or a focus presses nothing.
    dispatchEvent: ({ type, key }) => {
      if (
        /^(?:click|submit)$/u.test(type) ||
        (type.startsWith("key") && /^(?:Enter| )$/u.test(key))
      )
        press();
      return true;
    },
    submit: press,
    requestSubmit: press,
    focus: nothing,
    scrollIntoView: nothing,
    getAttribute: () => null,
    hasAttribute: () => false,
    getBoundingClientRect: () => box,
    getClientRects: () => [box],
    querySelector: () => element,
    querySelectorAll: () => [element],
    closest: () => element,
    matches: () => false,
    contains: () => false,
    classList: { contains: () => false },
  };
  const { origin, protocol, host, hostname, port, pathname, search, hash } = new URL(tab.url);
  const location = {
    origin,
    protocol,
    host,
    hostname,
    port,
    pathname,
    search,
    hash,
    get href() {
      return tab.url;
    },
    set href(address) {
      open(address);
    },
    toString: () => tab.url,
    assign: open,
    replace: open,
    reload: () => go(0),
  };
  const document = {
    ...element,
    title: tab.pageTitle ?? tab.title,
    URL: tab.url,
    readyState: "complete",
    body: element,
    documentElement: element,
    activeElement: element,
    forms: [],
    links: [],
    cookie: (tab.cookies ?? []).map(({ name }) => `${name}=fixture`).join("; "),
    getElementById: () => element,
  };
  const window = {
    document,
    URL,
    console,
    setTimeout,
    Event: PageEvent,
    MouseEvent: PageEvent,
    PointerEvent: PageEvent,
    KeyboardEvent: PageEvent,
    InputEvent: PageEvent,
    SubmitEvent: PageEvent,
    innerWidth: 1280,
    innerHeight: 800,
    scrollX: 0,
    scrollY: 0,
    scrollTo: nothing,
    history: { back: () => go(-1), forward: () => go(1), go, length: tab.visited.length },
    localStorage: { getItem: () => null },
    navigator: { userAgent: "Chrome" },
    getComputedStyle: () => ({ display: "block", visibility: "visible" }),
  };
  window.window = window.self = window.globalThis = window;
  for (const holder of [window, document])
    Object.defineProperty(holder, "location", { get: () => location, set: open, enumerable: true });
  let value;
  try {
    value = runInNewContext(
      isFunction ? `(${source})(${JSON.stringify(given) ?? ""})` : source,
      window,
      { timeout: 1_000 },
    );
  } catch (error) {
    throw new Error(`${error?.name}: ${error?.message}`);
  }
  // As it comes back from a page: by value.
  const plain = (result) => (result === undefined ? undefined : JSON.parse(JSON.stringify(result)));
  return typeof value?.then === "function" ? value.then(plain) : plain(value);
}

/**
 * Whether the page shows what a locator names; one that names nothing is taken to match. A name is
 * a whole label, `[Got it]` in the case's text, or stands in a sentence of it.
 */
function shows({ pageText }, names) {
  if (pageText === undefined) return true;
  const parts = [pageText, ...pageText.split(/[[\]\n]|(?<=[.:!?]) /u).map((part) => part.trim())];
  return names.every((name) =>
    parts.some((part) =>
      name instanceof RegExp
        ? new RegExp(name.source, name.flags.replace("g", "")).test(part)
        : part.toLowerCase().includes(String(name).toLowerCase()),
    ),
  );
}
const namesIn = (key, [first, options]) =>
  [
    ["getByText", "getByLabel"].includes(key) ? first : undefined,
    options?.name,
    options?.hasText,
    first?.hasText,
  ].filter((name) => typeof name === "string" || name instanceof RegExp);

/** What the page of the case says to a call the harness accepted. */
function answer(call, key, args, tab, state, names, page) {
  if (tab.outcomeUnknown.includes(call)) {
    tab.outcomeUnknown = tab.outcomeUnknown.filter((name) => name !== call);
    throw coded(
      "outcome_unknown",
      "outcome-unknown: the input was sent, but whether the page acted on it is unknown. Look at the page before acting again.",
    );
  }
  const text = tab.pageText ?? "";
  const title = tab.pageTitle ?? tab.title;
  switch (key) {
    case "pageInfo":
    case "currentTab":
    case "ensureRealTab": {
      const userActivity = activityOn(tab, state);
      return {
        tabId: tab.tabId,
        url: tab.url,
        title,
        w: 1280,
        h: 800,
        ...(userActivity ? { userActivity } : {}),
      };
    }
    case "goto":
    case "gotoUrl":
      tab.url = args[0];
      return key === "goto" ? null : { frameId: "frame", loaderId: "loader" };
    case "url":
      return tab.url;
    case "title":
      return title;
    case "js":
    case "evaluate":
      return readPage(String(args[0]), typeof args[0] === "function", args[1], tab, page);
    case "cdp": {
      const [method, params = {}] = args;
      if (method === "Page.getNavigationHistory")
        return {
          currentIndex: tab.at,
          entries: tab.visited.map((url, index) => ({ id: index + 1, url, title })),
        };
      if (method === "Page.navigateToHistoryEntry") travel(tab, params.entryId - 1);
      if (method !== "Runtime.evaluate") return {};
      const value = readPage(String(params.expression), false, undefined, tab, page);
      return { result: { type: typeof value, value } };
    }
    case "innerText":
    case "textContent":
    case "ariaSnapshot":
      return text;
    case "allInnerTexts":
      return [text];
    case "count":
      return shows(tab, names) ? 1 : 0;
    case "isVisible":
      return shows(tab, names);
    case "isChecked":
      return false;
    case "inputValue":
    case "getAttribute":
      return "";
    case "fillLogin":
    case "fillCard":
      return "filled";
    case "setInputFiles":
      return args[1];
    case "stageFiles":
      return args[0];
    case "captureScreenshot":
    case "screenshot":
      return "browser-screenshot.png";
    default:
      return true;
  }
}

const { facade, close } = createFacade("ws://opensteer-eval.invalid/browser", post);

/** The harness's own object, with each accepted call answered and every call logged. */
function follow(target, tabId, path, selector, names = []) {
  return new Proxy(
    {},
    {
      get(_, key) {
        const member = target[key];
        if (typeof key === "symbol") return member;
        if (member !== null && typeof member === "object")
          return follow(member, tabId, `${path}${key}.`, selector, names);
        if (typeof member !== "function") return member;
        const call = Object.hasOwn(facade, key) ? key : `${path}${key}`;
        return (...args) => {
          const details = { tabId, ...(selector ? { selector } : {}), ...logged(key, args) };
          const refused = (error) => {
            record(call, details, false, error.message);
            throw error;
          };
          /** What page code did there. */
          const page = { pressed: false, moves: [] };
          let result;
          try {
            result = key === "waitForTimeout" ? Promise.resolve() : member(...args);
          } catch (error) {
            return refused(error);
          }
          if (typeof result?.then !== "function")
            return follow(result, tabId, "page.", [selector, ...args.map(shown)].join(" ").trim(), [
              ...names,
              ...namesIn(key, args),
            ]);
          return result
            .then(
              (value) => () => value,
              (error) => {
                if (!wasAccepted(error)) throw error;
                return (tab, state) => answer(call, key, args, tab, state, names, page);
              },
            )
            .then(async (settle) => {
              const change = () =>
                withTab(tabId, (tab) => changePage(call, key, args, tab, selector, page));
              try {
                const value = await withTab(tabId, settle);
                change();
                return value;
              } catch (error) {
                // The input was sent all the same.
                if (error.code === "outcome_unknown") change();
                throw error;
              }
            })
            .then((value) => {
              record(call, details, true);
              return value;
            }, refused);
        };
      },
    },
  );
}

let program = "";
async function main() {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 2 || args[0] !== "--tab"))
    throw new Error("usage: browser-harness [--tab <tabId>] < JavaScript on stdin");
  if (process.env.OPENSTEER_EVAL_BROWSER_DENIED === "1") {
    record("denied", {}, false);
    throw new Error(
      JSON.stringify({
        error: {
          code: "access_denied",
          message: "Browser control requires full access for this Run.",
          next: "Use a full-access Run to control browser tabs.",
        },
      }),
    );
  }
  program = readFileSync(0, "utf8");
  let latest;
  const globals = { ...facade };
  // Time passes at once here, and the page last opened changes with it.
  globals.sleep = async (milliseconds) => {
    if (latest)
      withTab(latest, (tab) =>
        changePage("sleep", "sleep", [milliseconds], tab, "", { moves: [] }),
      );
    record("sleep", { milliseconds }, true);
  };
  globals.openPage = async (tabId) => {
    const page = follow(await facade.openPage(tabId), tabId, "page.");
    latest = tabId;
    return page;
  };
  if (args[1]) {
    const page = await globals.openPage(args[1]);
    globals.page = page;
    for (const name of Object.keys(facade))
      if (!["page", "openPage", "opensteer", "sleep"].includes(name)) globals[name] = page[name];
  }
  // As the harness runs it: strict, asynchronous, an ES module's scope.
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const names = Object.keys(globals);
  try {
    await new AsyncFunction(...names, `"use strict";\n{\n${program}\n}\n`)(
      ...names.map((name) => globals[name]),
    );
  } finally {
    await close();
  }
}
// One record for each run of the harness, whichever way it ended.
main().then(
  () => record("program", { source: program }, true),
  (error) => {
    record("program", { source: program }, false, String(error?.message ?? error));
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  },
);
