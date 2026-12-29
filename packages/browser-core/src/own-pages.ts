import type { ThisHomeAddressSet } from "@opensteer/shared/homeAddress";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { SessionCdpRouterError, type LeaveToPerson } from "./portable-session-cdp-router.js";

export const pageUnavailable = "That page is not available here.";

type Fields = Readonly<Record<string, unknown>>;

function asFields(value: unknown): Fields {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Fields)
    : {};
}

/** The parameters with which a command names a site: never what an agent types or runs. */
const addressKeys = new Set([
  "url",
  "urls",
  "origin",
  "securityOrigin",
  "storageKey",
  "storageId",
  "cookies",
  "domain",
]);

/** They clear every cookie of the profile; the rest go one site at a time. */
export const clearsAllCookies: ReadonlySet<string> = new Set([
  "Storage.clearCookies",
  "Network.clearBrowserCookies",
]);

/** Every command about cookies, and those that clear a site: a list would miss one some day. */
const aboutCookies = /(?:Cookies?|^Storage\.clearDataFor\w+)$/u;

/** The host a browser reads in it, whatever else it takes there; undefined where it reads none. */
function hostIn(address: string): string | undefined {
  return URL.canParse(address) ? new URL(address).hostname : undefined;
}

export const readsCookies = /^(?:Network|Storage|Page)\.get(?:All)?Cookies$/u;

/**
 * Opensteer's own pages, where the person acts as themselves, and their cookies, in a browser an
 * agent also works in. They stay the person's: the router (`SessionCdpRouter`), which every
 * agent's work in every kind of browser passes, asks this of what it is sent and of what it
 * answers. The list is the Home's (`ThisHomeAddressSet`); no browser keeps one of its own.
 *
 * What such a page or its site says stays with the person; what an agent's own page or that page's
 * site says is the agent's, the address it sends the tab to included.
 */
export class OwnPages {
  readonly home: ThisHomeAddressSet;

  constructor(home: ThisHomeAddressSet) {
    this.home = home;
  }

  /** Whether an address is one of them, in the form a browser reports it. */
  hides(url: unknown): boolean {
    return this.home.isPersons(url);
  }

  /** Whether a command names one of them as what it acts on. */
  isNamedBy(parameters: Fields | undefined): boolean {
    if (this.home.empty || !parameters) return false;
    return Object.entries(parameters).some(
      ([key, value]) => addressKeys.has(key) && this.#names(key, value),
    );
  }

  #names(key: string, value: unknown): boolean {
    // Every site's data is theirs too.
    if (key === "origin" && value === "*") return true;
    if (Array.isArray(value)) return value.some((entry) => this.#names(key, entry));
    if (typeof value === "string")
      return key === "domain"
        ? this.home.hasPersonsCookies(value)
        : this.home.isPersons(URL.canParse(value) ? new URL(value).href : value);
    return this.isNamedBy(asFields(value));
  }

  /** A browser keeps a cookie by its host alone, whichever scheme or port named it. */
  isChangedBy(method: string, parameters: Fields | undefined): boolean {
    if (this.home.empty || !aboutCookies.test(method)) return false;
    const { cookies } = asFields(parameters);
    // What can't be read here, a browser may read all the same.
    return [parameters, ...(Array.isArray(cookies) ? cookies : [])].some((entry: unknown) => {
      const { url, domain, origin, storageKey } = asFields(entry);
      if (typeof domain === "string" && domain !== "") {
        const host = hostIn(`http://${domain.trim().replace(/^\./u, "")}/`);
        if (host === undefined || this.home.reachesPersonsCookies(host)) return true;
      }
      return [url, origin, storageKey].some((address) => {
        if (typeof address !== "string" || address === "") return false;
        const host = hostIn(address);
        return host === undefined || this.home.hasPersonsCookies(host);
      });
    });
  }

  ownsCookie(cookie: unknown): boolean {
    const { domain } = asFields(cookie);
    return typeof domain === "string" && this.home.hasPersonsCookies(domain);
  }

  /** A reply without their cookies, and without the person's visits to them. */
  without(result: unknown): unknown {
    if (this.home.empty) return result;
    const { cookies, entries, frameTree } = asFields(result);
    if (this.hides(asFields(asFields(frameTree).frame).url))
      throw new SessionCdpRouterError("not_found", pageUnavailable);
    if (Array.isArray(cookies) && cookies.some((cookie) => this.ownsCookie(cookie)))
      return { ...asFields(result), cookies: cookies.filter((cookie) => !this.ownsCookie(cookie)) };
    const visited = (entry: unknown) => this.hides(asFields(entry).url);
    if (Array.isArray(entries) && entries.some(visited))
      return { ...asFields(result), entries: entries.filter((entry) => !visited(entry)) };
    return result;
  }

  /** The other cookies of a reply as ones long expired: set so, a browser drops each of them. */
  expired(result: unknown): readonly Fields[] {
    const { cookies } = asFields(result);
    if (!Array.isArray(cookies)) return [];
    return cookies
      .filter((cookie) => !this.ownsCookie(cookie))
      .map((cookie) => ({
        ...named(cookie),
        // A browser takes one without a name only with a value.
        value: asFields(cookie).name === "" ? "x" : "",
        expires: 1,
      }));
  }

  /** Whether one of the other cookies in `before` is still there, as it was, in `after`. */
  anySurvive(before: unknown, after: unknown): boolean {
    const others = (result: unknown) => {
      const { cookies } = asFields(result);
      return (Array.isArray(cookies) ? cookies : [])
        .filter((cookie) => !this.ownsCookie(cookie))
        .map((cookie) => {
          const { name, value, domain, path, partitionKey } = asFields(cookie);
          return JSON.stringify([name, value, domain, path, partitionKey]);
        });
    };
    const there = new Set(others(after));
    return others(before).some((cookie) => there.has(cookie));
  }
}

const cookieFields = [
  "name",
  "value",
  "domain",
  "path",
  "secure",
  "httpOnly",
  "sameSite",
  "priority",
  "sourceScheme",
  "sourcePort",
  "partitionKey",
] as const;

/** A cookie a browser reported, as `Storage.setCookies` names the same one. */
function named(cookie: unknown): Fields {
  const from = asFields(cookie);
  const next: Record<string, unknown> = {};
  for (const field of cookieFields) if (from[field] !== undefined) next[field] = from[field];
  // A host's own cookie names no domain when it is set, only the address it is for.
  if (typeof from.domain === "string" && !from.domain.startsWith(".")) {
    delete next.domain;
    const secure = from.secure === true || from.sourceScheme === "Secure";
    next.url = `${secure ? "https" : "http"}://${from.domain}/`;
  }
  return next;
}

/** Adds one; the oldest leaves for it when there are too many. */
function remember<Value>(kept: Map<string, Value>, id: string, value: Value, most: number): void {
  if (!kept.has(id) && kept.size >= most)
    for (const oldest of kept.keys()) {
      kept.delete(oldest);
      break;
    }
  kept.set(id, value);
}

/** What an agent is told of one network event. */
interface Told {
  readonly method: string;
  readonly parameters: Fields;
}

/** After so many requests to the person's pages, a channel hears of no new request at all. */
const mostOwn = 10_000;

/**
 * The requests of one agent's channel that go to one of the person's pages: nothing of them is
 * told to it, from the first event that says so, wherever they are redirected. And it names only
 * requests whose address it was told: their numbers can be guessed.
 */
export class OwnRequests {
  /** Never forgotten: what a request came to can be asked for long after its end. */
  readonly #ids = new Set<string>();
  readonly #told = {
    Network: new Map<string, true | { frameId: string }>(),
    Fetch: new Map<string, true>(),
  };
  /** Headers can come without their request's address, and wait for the event that has it. */
  readonly #waiting = new Map<string, readonly Told[]>();
  /** Chromium announces the document on the parent and finishes it in the frame's process. */
  frame?: { id: string; parent: () => OwnRequests | undefined };
  #finishedDocument: { frameId: string } | undefined;

  /** Whether a command names a request that this channel was not told of, or no longer may know. */
  isNamedBy(own: OwnPages, method: string, parameters: Fields | undefined): boolean {
    const { requestId } = asFields(parameters);
    const domain = domainOf(method);
    if (own.home.empty || typeof requestId !== "string" || !domain) return false;
    if (
      method === "Network.getResponseBody" &&
      this.#finishedDocument &&
      this.#ids.size < mostOwn &&
      !this.#ids.has(requestId)
    ) {
      const parent = this.frame?.parent();
      if (parent && parent.#told.Network.get(requestId) === this.#finishedDocument) return false;
    }
    return !this.#told[domain].has(requestId);
  }

  /** While a domain is off, a request can go on to one of the person's pages unheard. */
  sent(method: string): void {
    if (method !== "Network.disable" && method !== "Fetch.disable") return;
    this.#told[method === "Network.disable" ? "Network" : "Fetch"].clear();
    if (method === "Network.disable") {
      this.#waiting.clear();
      this.#finishedDocument = undefined;
    }
  }

  /**
   * What the agent hears upon a network event: it without the person's cookies, after what waited
   * for it; or nothing, when it is of a request to one of their pages.
   */
  observe(own: OwnPages, method: string, params: Fields): readonly Told[] {
    const domain = domainOf(method);
    if (own.home.empty || !domain) return [{ method, parameters: params }];
    const id = typeof params.requestId === "string" ? params.requestId : undefined;
    // A paused request has a number of its own, and that of the network's events.
    const network = domain === "Network" ? id : params.networkId;
    const urls = [params, params.request, params.response, params.redirectResponse]
      .map((from) => asFields(from).url)
      .filter((url) => url !== undefined);
    const told = id !== undefined && this.#told[domain].has(id);
    const theirs =
      (typeof network === "string" && this.#ids.has(network)) ||
      (!told && this.#ids.size >= mostOwn) ||
      urls.some((url) => own.hides(url)) ||
      // Sent with it. A browser lists one it kept back as well, as beside a neighbouring address.
      listed(params.associatedCookies).some(
        (entry) => listed(entry.blockedReasons).length === 0 && own.ownsCookie(entry.cookie),
      );
    if (theirs) {
      if (id !== undefined) this.#told[domain].delete(id);
      if (typeof network === "string") {
        this.#told.Network.delete(network);
        this.#waiting.delete(network);
        if (this.#ids.size < mostOwn) this.#ids.add(network);
      }
      return [];
    }
    const event = { method, parameters: withoutListed(own, params) };
    if (id === undefined) return [event];
    if (method === "Network.loadingFinished" && this.frame) {
      const parent = this.frame.parent();
      const document = parent && parent.#told.Network.get(id);
      if (document && document !== true && document.frameId === this.frame.id)
        this.#finishedDocument = document;
    }
    if (urls.length > 0) {
      const url = asFields(params.response).url;
      if (
        method === "Network.responseReceived" &&
        params.type === "Document" &&
        params.loaderId === id &&
        typeof params.frameId === "string" &&
        typeof url === "string" &&
        /^https?:\/\//iu.test(url)
      )
        remember(this.#told.Network, id, { frameId: params.frameId }, 16_384);
      else if (!told || method === "Network.requestWillBeSent")
        remember(this.#told[domain], id, true, 16_384);
      if (told || domain === "Fetch") return [event];
      const waited = this.#waiting.get(id) ?? [];
      this.#waiting.delete(id);
      return [...waited, event];
    }
    if (told) return [event];
    // The rest tells no more than the page's own scripts can read: frames of an open socket, an end.
    const parts = [params, asFields(params.request), asFields(params.response)];
    if (parts.every(({ headers }) => headers === undefined)) return [event];
    remember(this.#waiting, id, [...(this.#waiting.get(id) ?? []), event].slice(-32), 1_024);
    return [];
  }
}

function domainOf(method: string): "Network" | "Fetch" | undefined {
  return method.startsWith("Network.")
    ? "Network"
    : method.startsWith("Fetch.")
      ? "Fetch"
      : undefined;
}

/** The lists with which a network event names cookies that were kept back, each with its value. */
const cookieLists = ["associatedCookies", "blockedCookies", "exemptedCookies"] as const;

function listed(value: unknown): readonly Fields[] {
  return Array.isArray(value) ? value.map(asFields) : [];
}

function withoutListed(own: OwnPages, params: Fields): Fields {
  let next = params;
  for (const key of cookieLists) {
    const entries = params[key];
    if (!Array.isArray(entries)) continue;
    const rest = entries.filter((entry) => !own.ownsCookie(asFields(entry).cookie));
    if (rest.length !== entries.length) next = { ...next, [key]: rest };
  }
  return next;
}

/** A session of Opensteer's own on one page, beside the agents'. */
export interface OwnPageSession {
  send(method: string, parameters: Fields): Promise<unknown>;
  close(): Promise<void>;
}

/** Sends one command of an agent's; `sent` says that it is on its way to the browser. */
type Go<Result> = (sent: () => void) => Promise<Result>;

/** They bring back a page that does not answer, so they go to it after the wait all the same. */
const recovers = new Set(["Page.navigate", "Page.reload", "Page.close", "Page.stopLoading"]);
/** How long an agent's command waits for a page to answer. */
const answersMs = 2_000;
export const notAnswering = () =>
  new SessionCdpRouterError("conflict", "The page is not answering; try again.", { unsent: true });

interface Gate {
  held: Promise<OwnPageSession>;
  passed: boolean;
  /** Its page can't be asked: an agent may prepare the next one and go there, and it is asked then. */
  again?: boolean;
  /** What the browser said instead of where the page is. */
  why?: unknown;
}

/**
 * What a client says to every tab as it connects. Nothing of it runs in the next document, so it
 * goes as it always went, and no tab is asked anything until an agent works in it.
 */
function onlyConnects(method: string, parameters: Fields | undefined): boolean {
  return (
    (method.endsWith(".enable") && method !== "Debugger.enable" && method !== "Fetch.enable") ||
    connects.has(method) ||
    (method === "Page.addScriptToEvaluateOnNewDocument" && parameters?.source === "")
  );
}
const connects = new Set([
  "Browser.getWindowForTarget",
  "Emulation.setFocusEmulationEnabled",
  // Session rendering overrides install no script or binding in a future document.
  "Emulation.setEmulatedMedia",
  "Page.setFontFamilies",
  "Page.createIsolatedWorld",
  "Page.getFrameTree",
  "Page.setLifecycleEventsEnabled",
  "Runtime.runIfWaitingForDebugger",
  "Target.setAutoAttach",
]);

/** They answer what a page waits for. */
const answers = new Set([
  "Fetch.continueRequest",
  "Fetch.continueResponse",
  "Fetch.continueWithAuth",
  "Fetch.failRequest",
  "Fetch.fulfillRequest",
  "Page.handleJavaScriptDialog",
]);

/**
 * What a client sets before it goes anywhere: it does nothing to the page that is there, and the
 * next one loads with it only while an agent is on the tab.
 */
function onlyPrepares(method: string, parameters: Fields | undefined): boolean {
  if (method === "Page.addScriptToEvaluateOnNewDocument")
    return parameters?.runImmediately !== true;
  return method.startsWith("Emulation.") || prepares.has(method);
}
const prepares = new Set([
  "Fetch.disable",
  "Fetch.enable",
  "Network.setBypassServiceWorker",
  "Network.setCacheDisabled",
  "Network.setExtraHTTPHeaders",
  "Network.setUserAgentOverride",
  "Page.removeScriptToEvaluateOnNewDocument",
  "Page.setBypassCSP",
  "Page.setInterceptFileChooserDialog",
  "Runtime.addBinding",
  "Runtime.removeBinding",
]);

/**
 * For a browser whose root takes no `Fetch`: each page an agent works on has one session more, on
 * which a document of the person's own waits until the agents have left. It asks for nothing else,
 * so no other request is ever held up.
 */
export class OwnDocumentGates {
  readonly #open: (targetId: string, onPaused: (paused: Fields) => void) => Promise<OwnPageSession>;
  readonly #gates = new Map<string, Gate>();
  #home: ThisHomeAddressSet | undefined;
  #leave: LeaveToPerson | undefined;

  constructor(
    open: (targetId: string, onPaused: (paused: Fields) => void) => Promise<OwnPageSession>,
  ) {
    this.#open = open;
  }

  /** Each page is asked for the new addresses, and an agent's work on it waits until it is. */
  async set(home: ThisHomeAddressSet, leave: LeaveToPerson): Promise<void> {
    this.#home = home;
    this.#leave = leave;
    await Promise.allSettled(
      [...this.#gates].map(([targetId, gate]) =>
        this.#wait(targetId, gate, async (session) => {
          const asked = this.#ask(session, home, gate);
          await withTimeout(asked, answersMs, { timeoutError: notAnswering }).catch(
            async (error: unknown) => {
              await this.#letGo(targetId, session);
              throw error;
            },
          );
        }),
      ),
    );
  }

  /** Whoever works on the page waits for this too. */
  #wait(targetId: string, gate: Gate, next?: (session: OwnPageSession) => Promise<void>) {
    const held = next
      ? gate.held.then(async (session) => {
          await next(session);
          return session;
        })
      : gate.held;
    Object.assign(gate, { held, passed: false });
    return held.then(
      () => {
        if (gate.held === held) gate.passed = !gate.again;
      },
      () => {
        if (this.#gates.get(targetId) === gate) this.#gates.delete(targetId);
      },
    );
  }

  /** The page is gone, and its session with it. */
  drop(targetId: string): void {
    this.#gates.delete(targetId);
  }

  clear(): void {
    this.#gates.clear();
  }

  /**
   * The way an agent's session sends to its page. The first command that works there waits until
   * the page can be held, and those after it behind it; `onHeld` says so, for whoever sends to
   * other pages.
   */
  line(
    targetId: string,
  ): <Result>(
    method: string,
    parameters: Fields | undefined,
    go: Go<Result>,
    onHeld?: () => void,
  ) => Promise<Result> {
    let last: Promise<void> | undefined;
    return async (method, parameters, go, onHeld) => {
      // A page answers nothing until its dialog, or the request it waits for, is answered itself.
      if (answers.has(method)) return go(() => undefined);
      const works = !onlyConnects(method, parameters);
      const acts = works && !onlyPrepares(method, parameters);
      const held = works ? this.#held(targetId, acts) : undefined;
      if (!held && !last) return go(() => undefined);
      const before = last;
      const turn = Promise.withResolvers<void>();
      last = turn.promise;
      onHeld?.();
      try {
        let silent = false;
        const asked = async () => {
          await Promise.all([held, before]);
          // What went before may have taken the page elsewhere.
          if (works) await this.#held(targetId, acts);
        };
        const ready = withTimeout(asked(), answersMs, {
          timeoutError: () => {
            silent = true;
            return notAnswering();
          },
        });
        // A reload that brings a script along would run it wherever the page goes.
        const recovering = recovers.has(method) && parameters?.scriptToEvaluateOnLoad === undefined;
        await ready.catch((error: unknown) => {
          if (!recovering || !silent) throw error;
        });
        if (acts && !recovering && this.#gates.get(targetId)?.again)
          throw (
            this.#gates.get(targetId)?.why ??
            new SessionCdpRouterError(
              "conflict",
              "This page is the browser's own; go to another address first.",
              { unsent: true },
            )
          );
        return await go(turn.resolve);
      } finally {
        turn.resolve();
        if (last === turn.promise) last = undefined;
      }
    };
  }

  /** What a command waits for; one that acts on the page (`acts`) asks it again where it must be. */
  #held(targetId: string, acts: boolean): Promise<unknown> | undefined {
    const home = this.#home;
    if (!home || home.empty) return undefined;
    let gate = this.#gates.get(targetId);
    if (!gate) {
      const opened: Gate = { held: this.#hold(targetId, home, () => opened), passed: false };
      gate = opened;
      this.#gates.set(targetId, gate);
      void this.#wait(targetId, gate);
    } else if (gate.again && acts) {
      const asked = gate;
      void this.#wait(targetId, asked, (session) =>
        this.#ask(session, home, asked).catch(async (error: unknown) => {
          await session.close().catch(() => undefined);
          throw error;
        }),
      );
    }
    return gate.passed ? undefined : gate.held;
  }

  async #hold(
    targetId: string,
    home: ThisHomeAddressSet,
    gate: () => Gate,
  ): Promise<OwnPageSession> {
    let session: OwnPageSession | undefined;
    session = await this.#open(targetId, (paused) => {
      if (session) void this.#release(targetId, session, paused).catch(() => undefined);
    });
    try {
      await this.#ask(session, home, gate());
      return session;
    } catch (error) {
      await session.close().catch(() => undefined);
      throw error;
    }
  }

  /** From here on the page waits, and it is on none of the person's own nor has one behind it. */
  async #ask(session: OwnPageSession, home: ThisHomeAddressSet, gate: Gate): Promise<void> {
    await session.send("Fetch.enable", { patterns: ownDocumentPatterns(home) });
    // A page that is on its way answers nothing until it has arrived: only then is it sure that
    // it did not set out before it could be asked to wait.
    const arrived = async () => {
      const { frameTree } = asFields(await session.send("Page.getFrameTree", {}));
      const { url } = asFields(asFields(frameTree).frame);
      if (home.isPersons(url))
        throw new SessionCdpRouterError("not_found", pageUnavailable, { unsent: true });
      return url;
    };
    let why: unknown;
    const url = await arrived().catch((error: unknown) => {
      // The page has ended: a reload or another address brings the tab back.
      if (error instanceof SessionCdpRouterError) throw error;
      why = error ?? new Error("The page did not answer.");
    });
    if (why) {
      Object.assign(gate, { again: true, why });
      return;
    }
    const told = await session.send("Page.getNavigationHistory", {}).catch((error: unknown) => {
      // A cloud browser may say nothing about a page of its own.
      if (typeof url !== "string" || !/^chrome(?:-untrusted|-error)?:/iu.test(url)) throw error;
      return undefined;
    });
    if (!told) {
      Object.assign(gate, { again: true, why: undefined });
      return;
    }
    const { entries } = asFields(told);
    // A tab with one of theirs in its history starts a new one when an agent starts to work in it.
    if (listed(entries).some((entry) => home.isPersons(entry.url))) {
      await session.send("Page.resetNavigationHistory", {});
      await arrived();
    }
    Object.assign(gate, { again: false, why: undefined });
  }

  async #release(targetId: string, session: OwnPageSession, paused: Fields): Promise<void> {
    const { requestId, request } = paused;
    if (!this.#home?.isPersons(asFields(request).url)) {
      // An address that only names one of them. Where the browser doesn't let it go on, as on a
      // page of its own, it goes the way of the person's, so it never hangs.
      const went = session.send("Fetch.continueRequest", { requestId });
      const refused = () => new Error("Not let go.");
      if (
        await withTimeout(went, answersMs, { timeoutError: refused }).then(
          () => true,
          () => false,
        )
      )
        return;
    }
    await this.#letGo(targetId, session);
  }

  /** No agent is there: with its session the page is let go of altogether, whatever it is on. */
  async #letGo(targetId: string, session: OwnPageSession): Promise<void> {
    try {
      await this.#leave?.(targetId);
    } catch {
      await session.send("Page.stopLoading", {});
    }
    this.#gates.delete(targetId);
    await session.close();
  }
}

/** What `Fetch.enable` takes to be asked for these documents; the set itself decides each one. */
export function ownDocumentPatterns(home: ThisHomeAddressSet): Fields[] {
  return home.personsNeedles.map((needle) => ({
    urlPattern: `*${needle}*`,
    resourceType: "Document",
    requestStage: "Request",
  }));
}
