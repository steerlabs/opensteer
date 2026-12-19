import { contextBridge, ipcRenderer } from "electron";

const CALL_CHANNEL = "opensteer-crx:call";
const LISTEN_CHANNEL = "opensteer-crx:listen";
const UNLISTEN_CHANNEL = "opensteer-crx:unlisten";
const EVENT_PREFIX = "opensteer-crx:event:";

function isExtensionContext(): boolean {
  if (process.type === "service-worker") return true;
  try {
    return globalThis.location?.protocol === "chrome-extension:";
  } catch {
    return false;
  }
}

interface InternalBridge {
  invoke: (method: string, args: unknown[]) => Promise<unknown>;
  addListener: (eventName: string, callback: (...args: unknown[]) => void) => void;
  removeListener: (eventName: string, callback: (...args: unknown[]) => void) => void;
}

function installExtensionApis(): void {
  const listenerCounts = new Map<string, number>();
  const wrappedCallbacks = new WeakMap<
    (...args: unknown[]) => void,
    Map<string, (_event: Electron.IpcRendererEvent, ...args: unknown[]) => void>
  >();

  const bridge: InternalBridge = {
    invoke: (method, args) => ipcRenderer.invoke(CALL_CHANNEL, method, ...args),
    addListener: (eventName, callback) => {
      let byEvent = wrappedCallbacks.get(callback);
      if (!byEvent) {
        byEvent = new Map();
        wrappedCallbacks.set(callback, byEvent);
      }
      if (byEvent.has(eventName)) return;
      const wrapped = (_event: Electron.IpcRendererEvent, ...args: unknown[]) => callback(...args);
      byEvent.set(eventName, wrapped);
      const count = listenerCounts.get(eventName) ?? 0;
      if (count === 0) ipcRenderer.send(LISTEN_CHANNEL, eventName);
      listenerCounts.set(eventName, count + 1);
      ipcRenderer.addListener(`${EVENT_PREFIX}${eventName}`, wrapped);
    },
    removeListener: (eventName, callback) => {
      const byEvent = wrappedCallbacks.get(callback);
      const wrapped = byEvent?.get(eventName);
      if (!byEvent || !wrapped) return;
      byEvent.delete(eventName);
      ipcRenderer.removeListener(`${EVENT_PREFIX}${eventName}`, wrapped);
      const count = (listenerCounts.get(eventName) ?? 1) - 1;
      if (count <= 0) {
        listenerCounts.delete(eventName);
        ipcRenderer.send(UNLISTEN_CHANNEL, eventName);
      } else {
        listenerCounts.set(eventName, count);
      }
    },
  };

  function mainWorldScript(internal: InternalBridge): void {
    if (!internal) return;

    const chromeObj = ((globalThis as { chrome?: Record<string, unknown> }).chrome ??= {});
    const runtimeObj = ((chromeObj.runtime as Record<string, unknown> | undefined) ??
      (chromeObj.runtime = {})) as Record<string, unknown>;
    const manifest =
      typeof runtimeObj.getManifest === "function"
        ? ((runtimeObj.getManifest as () => Record<string, unknown>)() ?? {})
        : {};

    const setLastError = (message: string | undefined) => {
      const targetRuntime =
        chromeObj.runtime && typeof chromeObj.runtime === "object"
          ? (chromeObj.runtime as Record<string, unknown>)
          : runtimeObj;
      try {
        Object.defineProperty(targetRuntime, "lastError", {
          value: message ? { message } : undefined,
          configurable: true,
          writable: true,
          enumerable: true,
        });
      } catch {
        targetRuntime.lastError = message ? { message } : undefined;
      }
    };

    const withCallback =
      (run: (args: unknown[]) => Promise<unknown>) =>
      (...args: unknown[]) => {
        const callback =
          typeof args[args.length - 1] === "function"
            ? (args.pop() as (result?: unknown) => void)
            : undefined;
        if (!callback) return run(args);
        void run(args).then(
          (value) => {
            setLastError(undefined);
            callback(value);
          },
          (error: unknown) => {
            setLastError(error instanceof Error ? error.message : String(error));
            try {
              callback(undefined);
            } finally {
              setLastError(undefined);
            }
          },
        );
        return undefined;
      };

    const callApi = (
      method: string,
      options: {
        readonly noop?: boolean;
        readonly defaultResponse?: unknown;
        readonly prepare?: (args: unknown[]) => Promise<unknown[]> | unknown[];
      } = {},
    ) =>
      withCallback(async (args) => {
        if (options.noop) return options.defaultResponse;
        return await internal.invoke(method, options.prepare ? await options.prepare(args) : args);
      });

    const isRecord = (value: unknown): value is Record<string, unknown> =>
      value !== null && typeof value === "object" && !Array.isArray(value);

    const maxFilterItems = 32;
    const maxFilterText = 2_048;
    const maxRegexUrl = 8_192;
    const comparisonFields = (["host", "path", "query", "url"] as const).flatMap((component) =>
      (["Equals", "Contains", "Prefix", "Suffix"] as const).map((operation) => ({
        component,
        operation,
        field: `${component}${operation}`,
      })),
    );
    const urlFilterFields = new Set([
      ...comparisonFields.map(({ field }) => field),
      "urlMatches",
      "originAndPathMatches",
      "schemes",
      "ports",
    ]);

    function compileFilterPattern(value: unknown): RegExp | undefined {
      if (value === undefined) return undefined;
      if (typeof value !== "string" || value.length > 256) {
        throw new TypeError("URL filter regex must be a string of at most 256 characters.");
      }
      // Only simple atoms and one repetition are supported. Anchor unbounded
      // repetitions so the matcher cannot repeat the scan at every URL offset.
      const token =
        /(?:\\[^0-9]|\[(?:\\.|[^\\\]])*\]|[^\\[\]()|*+?{}^$])([*+?]|\{\d{1,3}(?:,\d{0,3})?\})?/uy;
      let offset = value.startsWith("^") ? 1 : 0;
      let repeated = false;
      while (offset < value.length && !(value[offset] === "$" && offset === value.length - 1)) {
        token.lastIndex = offset;
        const match = token.exec(value);
        if (!match) throw new TypeError("Unsupported URL filter regex syntax.");
        const repetition = match[1];
        if (repetition) {
          if (repeated || (!value.startsWith("^") && repetition !== "?")) {
            throw new TypeError("Unsupported URL filter regex repetition.");
          }
          repeated = true;
        }
        offset = token.lastIndex;
      }
      try {
        return new RegExp(value, "u");
      } catch {
        throw new TypeError("Invalid URL filter regex.");
      }
    }

    function filterList<T>(value: unknown, item: (value: unknown) => T): T[] | undefined {
      if (value === undefined) return undefined;
      if (!Array.isArray(value)) throw new TypeError("Invalid URL filter list.");
      const { length } = value;
      if (!Number.isInteger(length) || length < 0 || length > maxFilterItems) {
        throw new TypeError("Invalid URL filter list.");
      }
      return Array.from({ length }, (_, index) => item(value[index]));
    }

    function filterPort(value: unknown): number {
      if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 65_535) {
        throw new TypeError("Invalid URL filter port.");
      }
      return value;
    }

    function compileNavigationFilter(filter: unknown): ((url: unknown) => boolean) | undefined {
      if (filter === undefined) return undefined;
      if (!isRecord(filter) || Object.keys(filter).some((field) => field !== "url")) {
        throw new TypeError("Invalid navigation event filter.");
      }
      const matchers = filterList(filter.url, (rule) => {
        if (!isRecord(rule) || Object.keys(rule).some((field) => !urlFilterFields.has(field))) {
          throw new TypeError("Invalid URL filter.");
        }
        const urlMatches = compileFilterPattern(rule.urlMatches);
        const originAndPathMatches = compileFilterPattern(rule.originAndPathMatches);
        const schemes = filterList(rule.schemes, (scheme) => {
          if (typeof scheme !== "string" || !/^[a-z][a-z0-9+.-]{0,31}$/u.test(scheme)) {
            throw new TypeError("Invalid URL filter scheme.");
          }
          return scheme;
        });
        const ports = filterList(rule.ports, (port) => {
          if (!Array.isArray(port)) return filterPort(port);
          if (port.length !== 2) throw new TypeError("Invalid URL filter port range.");
          const min = filterPort(port[0]);
          const max = filterPort(port[1]);
          if (min > max) throw new TypeError("Invalid URL filter port range.");
          return [min, max] as const;
        });
        const checks = comparisonFields.flatMap(({ component, operation, field }) => {
          const value = rule[field];
          if (value === undefined) return [];
          if (typeof value !== "string" || value.length > maxFilterText) {
            throw new TypeError("Invalid URL filter comparison.");
          }
          return [{ component, operation, value }];
        });

        return (url: URL, full: string, originAndPath: string) => {
          const scheme = url.protocol.slice(0, -1);
          const defaultPorts: Record<string, number> = {
            http: 80,
            https: 443,
            ws: 80,
            wss: 443,
            ftp: 21,
          };
          const port = url.port ? Number(url.port) : (defaultPorts[scheme] ?? -1);
          if (schemes && !schemes.includes(scheme)) return false;
          if (
            ports &&
            !ports.some((range) =>
              typeof range === "number" ? port === range : port >= range[0] && port <= range[1],
            )
          )
            return false;
          if (urlMatches && (full.length > maxRegexUrl || !urlMatches.test(full))) return false;
          if (
            originAndPathMatches &&
            (originAndPath.length > maxRegexUrl || !originAndPathMatches.test(originAndPath))
          )
            return false;

          const parts = {
            host: url.hostname,
            path: url.pathname,
            query: url.search.slice(1),
            url: full,
          };
          return checks.every(({ component, operation, value }) => {
            const actual = parts[component];
            if (component === "host" && value.startsWith(".")) {
              // Host filters can match a component boundary at the beginning of the hostname.
              if (operation === "Contains") return `.${actual}`.includes(value);
              if (operation === "Prefix") return `.${actual}`.startsWith(value);
              if (operation === "Equals") return `.${actual}` === value;
            }
            if (component === "query" && value.startsWith("?")) {
              return operation === "Equals" || operation === "Suffix"
                ? url.search === value
                : url.search.startsWith(value);
            }
            switch (operation) {
              case "Equals":
                return actual === value;
              case "Contains":
                return actual.includes(value);
              case "Prefix":
                return actual.startsWith(value);
              case "Suffix":
                return actual.endsWith(value);
            }
          });
        };
      });

      if (!matchers?.length) return undefined;
      return (rawUrl) => {
        if (typeof rawUrl !== "string") return false;
        let url: URL;
        try {
          url = new URL(rawUrl);
        } catch {
          return false;
        }
        url.username = "";
        url.password = "";
        url.hash = "";
        const full = url.href;
        const query = full.indexOf("?");
        const originAndPath = query < 0 ? full : full.slice(0, query);
        return matchers.some((matches) => matches(url, full, originAndPath));
      };
    }

    type EventCallback = (...args: unknown[]) => void;

    class ExtensionEvent {
      readonly #name: string;
      readonly #callbacks = new Map<EventCallback, EventCallback>();
      constructor(name: string) {
        this.#name = name;
      }
      addListener(callback: EventCallback, filter?: unknown): void {
        if (typeof callback !== "function" || this.#callbacks.has(callback)) return;
        const matches =
          this.#name.startsWith("webNavigation.") && this.#name !== "webNavigation.onTabReplaced"
            ? compileNavigationFilter(filter)
            : undefined;
        const listener: EventCallback = matches
          ? (...args) => {
              if (isRecord(args[0]) && matches(args[0].url)) callback(...args);
            }
          : callback;
        this.#callbacks.set(callback, listener);
        internal.addListener(this.#name, listener);
      }
      removeListener(callback: EventCallback): void {
        const listener = this.#callbacks.get(callback);
        if (!listener) return;
        this.#callbacks.delete(callback);
        internal.removeListener(this.#name, listener);
      }
      hasListener(callback: EventCallback): boolean {
        return this.#callbacks.has(callback);
      }
      hasListeners(): boolean {
        return this.#callbacks.size > 0;
      }
    }

    async function imageDataToDataUrl(imageData: ImageData): Promise<string | null> {
      if (typeof OffscreenCanvas !== "undefined") {
        const canvas = new OffscreenCanvas(imageData.width, imageData.height);
        const ctx = canvas.getContext("2d");
        if (!ctx) return null;
        ctx.putImageData(imageData, 0, 0);
        const blob = await canvas.convertToBlob({ type: "image/png" });
        const bytes = new Uint8Array(await blob.arrayBuffer());
        let binary = "";
        for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
        return `data:image/png;base64,${btoa(binary)}`;
      }
      if (typeof document !== "undefined") {
        const canvas = document.createElement("canvas");
        canvas.width = imageData.width;
        canvas.height = imageData.height;
        const ctx = canvas.getContext("2d");
        if (!ctx) return null;
        ctx.putImageData(imageData, 0, 0);
        return canvas.toDataURL("image/png");
      }
      return null;
    }

    const prepareSetIcon = async (args: unknown[]): Promise<unknown[]> => {
      const details = args[0];
      if (!details || typeof details !== "object") return args;
      const copy: Record<string, unknown> = { ...(details as Record<string, unknown>) };
      const rawImageData = copy.imageData;
      if (rawImageData) {
        if (typeof ImageData !== "undefined" && rawImageData instanceof ImageData) {
          copy.imageData = await imageDataToDataUrl(rawImageData);
        } else if (typeof rawImageData === "object") {
          const encoded: Record<string, string> = {};
          for (const [size, item] of Object.entries(rawImageData as Record<string, unknown>)) {
            if (typeof ImageData !== "undefined" && item instanceof ImageData) {
              const url = await imageDataToDataUrl(item);
              if (url) encoded[size] = url;
            }
          }
          copy.imageData = encoded;
        }
      }
      return [copy];
    };

    // Augment existing native namespaces in place when possible so native descriptors
    // and live getters (such as chrome.runtime.id / lastError) are preserved intact.
    const extendNamespace = (name: string, additions: Record<string, unknown>) => {
      const existing = chromeObj[name];
      if (existing && typeof existing === "object") {
        try {
          for (const [key, value] of Object.entries(additions)) {
            if (name === "privacy" && key in existing) continue;
            Object.defineProperty(existing, key, {
              value,
              enumerable: true,
              configurable: true,
              writable: true,
            });
          }
          return;
        } catch {
          // Preserve native privacy getters even on a non-extensible namespace.
          if (name === "privacy") {
            const augmented = Object.create(
              Object.getPrototypeOf(existing),
              Object.getOwnPropertyDescriptors(existing),
            );
            for (const [key, value] of Object.entries(additions)) {
              if (!(key in existing)) augmented[key] = value;
            }
            Reflect.defineProperty(chromeObj, name, { value: augmented });
            return;
          }
          // Fall back to defining a fresh merged namespace if the native object is non-extensible.
        }
      }
      const merged =
        existing && typeof existing === "object"
          ? Object.assign(Object.create(Object.getPrototypeOf(existing)), existing, additions)
          : { ...additions };
      Object.defineProperty(chromeObj, name, {
        value: merged,
        enumerable: true,
        configurable: true,
      });
    };

    if (manifest.action && typeof manifest.action === "object") {
      extendNamespace("action", {
        setTitle: callApi("action.setTitle"),
        getTitle: callApi("action.getTitle"),
        setIcon: callApi("action.setIcon", { prepare: prepareSetIcon }),
        setPopup: callApi("action.setPopup"),
        getPopup: callApi("action.getPopup"),
        setBadgeText: callApi("action.setBadgeText"),
        getBadgeText: callApi("action.getBadgeText"),
        setBadgeBackgroundColor: callApi("action.setBadgeBackgroundColor"),
        getBadgeBackgroundColor: callApi("action.getBadgeBackgroundColor"),
        getUserSettings: callApi("action.getUserSettings"),
        enable: callApi("action.enable"),
        disable: callApi("action.disable"),
        isEnabled: callApi("action.isEnabled"),
        openPopup: callApi("action.openPopup"),
        onClicked: new ExtensionEvent("action.onClicked"),
      });
    }

    extendNamespace("tabs", {
      TAB_ID_NONE: -1,
      get: callApi("tabs.get"),
      getCurrent: callApi("tabs.getCurrent"),
      getAllInWindow: callApi("tabs.getAllInWindow"),
      query: callApi("tabs.query"),
      create: callApi("tabs.create"),
      update: callApi("tabs.update"),
      remove: callApi("tabs.remove"),
      reload: callApi("tabs.reload"),
      goBack: callApi("tabs.goBack"),
      goForward: callApi("tabs.goForward"),
      insertCSS: callApi("tabs.insertCSS"),
      onCreated: new ExtensionEvent("tabs.onCreated"),
      onUpdated: new ExtensionEvent("tabs.onUpdated"),
      onRemoved: new ExtensionEvent("tabs.onRemoved"),
      onActivated: new ExtensionEvent("tabs.onActivated"),
    });

    extendNamespace("windows", {
      WINDOW_ID_NONE: -1,
      WINDOW_ID_CURRENT: -2,
      get: callApi("windows.get"),
      getCurrent: callApi("windows.getCurrent"),
      getLastFocused: callApi("windows.getLastFocused"),
      getAll: callApi("windows.getAll"),
      create: callApi("windows.create"),
      update: callApi("windows.update"),
      remove: callApi("windows.remove"),
      onCreated: new ExtensionEvent("windows.onCreated"),
      onRemoved: new ExtensionEvent("windows.onRemoved"),
      onFocusChanged: new ExtensionEvent("windows.onFocusChanged"),
      onBoundsChanged: new ExtensionEvent("windows.onBoundsChanged"),
    });

    extendNamespace("cookies", {
      get: callApi("cookies.get"),
      getAll: callApi("cookies.getAll"),
      set: callApi("cookies.set"),
      remove: callApi("cookies.remove"),
      getAllCookieStores: callApi("cookies.getAllCookieStores"),
      onChanged: new ExtensionEvent("cookies.onChanged"),
    });

    let menuCounter = 0;
    const createMenuCall = callApi("contextMenus.create");
    extendNamespace("contextMenus", {
      create(createProperties: Record<string, unknown>, callback?: () => void) {
        const props = { ...createProperties };
        if (props.id === undefined) props.id = `menu-${++menuCounter}`;
        void createMenuCall(props, ...(callback ? [callback] : []));
        return props.id;
      },
      update: callApi("contextMenus.update"),
      remove: callApi("contextMenus.remove"),
      removeAll: callApi("contextMenus.removeAll"),
      onClicked: new ExtensionEvent("contextMenus.onClicked"),
    });

    extendNamespace("webNavigation", {
      getFrame: callApi("webNavigation.getFrame"),
      getAllFrames: callApi("webNavigation.getAllFrames"),
      onBeforeNavigate: new ExtensionEvent("webNavigation.onBeforeNavigate"),
      onCommitted: new ExtensionEvent("webNavigation.onCommitted"),
      onCompleted: new ExtensionEvent("webNavigation.onCompleted"),
      onErrorOccurred: new ExtensionEvent("webNavigation.onErrorOccurred"),
      onDOMContentLoaded: new ExtensionEvent("webNavigation.onDOMContentLoaded"),
      onHistoryStateUpdated: new ExtensionEvent("webNavigation.onHistoryStateUpdated"),
      onCreatedNavigationTarget: new ExtensionEvent("webNavigation.onCreatedNavigationTarget"),
      onTabReplaced: new ExtensionEvent("webNavigation.onTabReplaced"),
    });

    const existingPrivacy = chromeObj.privacy;
    if (
      Array.isArray(manifest.permissions) &&
      manifest.permissions.includes("privacy") &&
      !(existingPrivacy && typeof existingPrivacy === "object" && "services" in existingPrivacy)
    ) {
      const readOnlySetting = <T>(group: string, name: string, value: T) => {
        const refuse = withCallback(async () => {
          throw new Error(`chrome.privacy.${group}.${name} is not controllable.`);
        });
        return {
          get: withCallback(async () => ({ value, levelOfControl: "not_controllable" })),
          set: refuse,
          clear: refuse,
          onChange: new ExtensionEvent(`privacy.${group}.${name}.onChange`),
        };
      };
      const services = [
        "alternateErrorPagesEnabled",
        "autofillAddressEnabled",
        "autofillCreditCardEnabled",
        "autofillEnabled",
        "passwordSavingEnabled",
        "safeBrowsingEnabled",
        "safeBrowsingExtendedReportingEnabled",
        "searchSuggestEnabled",
        "spellingServiceEnabled",
        "translationServiceEnabled",
      ];
      const websites = [
        "adMeasurementEnabled",
        "doNotTrackEnabled",
        "fledgeEnabled",
        "hyperlinkAuditingEnabled",
        "protectedContentEnabled",
        "referrersEnabled",
        "thirdPartyCookiesAllowed",
        "topicsEnabled",
      ];
      extendNamespace("privacy", {
        network: {
          networkPredictionEnabled: readOnlySetting("network", "networkPredictionEnabled", false),
          webRTCIPHandlingPolicy: readOnlySetting("network", "webRTCIPHandlingPolicy", "default"),
        },
        services: Object.fromEntries(
          services.map((name) => [name, readOnlySetting("services", name, false)]),
        ),
        websites: Object.fromEntries(
          websites.map((name) => [name, readOnlySetting("websites", name, false)]),
        ),
      });
    }

    extendNamespace("notifications", {
      create: callApi("notifications.create"),
      update: callApi("notifications.update"),
      clear: callApi("notifications.clear"),
      getAll: callApi("notifications.getAll"),
      getPermissionLevel: callApi("notifications.getPermissionLevel"),
      onClicked: new ExtensionEvent("notifications.onClicked"),
      onButtonClicked: new ExtensionEvent("notifications.onButtonClicked"),
      onClosed: new ExtensionEvent("notifications.onClosed"),
    });

    extendNamespace("permissions", {
      contains: callApi("permissions.contains"),
      getAll: callApi("permissions.getAll"),
      remove: callApi("permissions.remove"),
      request: callApi("permissions.request"),
      onAdded: new ExtensionEvent("permissions.onAdded"),
      onRemoved: new ExtensionEvent("permissions.onRemoved"),
    });

    extendNamespace("commands", {
      getAll: callApi("commands.getAll"),
      onCommand: new ExtensionEvent("commands.onCommand"),
    });

    const nativeGetContexts =
      typeof runtimeObj.getContexts === "function"
        ? (runtimeObj.getContexts as (filter: unknown) => Promise<unknown>).bind(runtimeObj)
        : undefined;
    const contextFilterFields = {
      contextTypes: "contextType",
      contextIds: "contextId",
      documentIds: "documentId",
      documentOrigins: "documentOrigin",
      documentUrls: "documentUrl",
      frameIds: "frameId",
      tabIds: "tabId",
      windowIds: "windowId",
    } as const;
    const isHostedContext = (type: unknown) => type === "POPUP" || type === "TAB";
    const getContexts = withCallback(async ([rawFilter = {}]) => {
      if (!isRecord(rawFilter)) throw new TypeError("ContextFilter must be an object.");
      const filter = { ...rawFilter };
      for (const key of Object.keys(contextFilterFields)) {
        const values = filter[key];
        if (values === undefined) continue;
        if (!Array.isArray(values)) throw new TypeError(`ContextFilter.${key} must be an array.`);
        filter[key] = [...values];
      }
      if (filter.incognito !== undefined && typeof filter.incognito !== "boolean") {
        throw new TypeError("ContextFilter.incognito must be a boolean.");
      }
      const wantsNative =
        !Array.isArray(filter.contextTypes) ||
        filter.contextTypes.some((type) => !isHostedContext(type));
      const [native, hosted] = await Promise.all([
        wantsNative && nativeGetContexts ? nativeGetContexts(filter) : [],
        internal.invoke("runtime.getContexts", []),
      ]);
      // Electron classifies neither its ordinary tabs nor its hosted toolbar windows
      // as Chromium extension views. Keep Chromium's other contexts authoritative.
      const candidates = [
        ...(Array.isArray(native)
          ? native.filter((item: unknown) => isRecord(item) && !isHostedContext(item.contextType))
          : []),
        ...(Array.isArray(hosted) ? hosted : []),
      ];
      const seenContexts = new Set<string>();
      const seenDocuments = new Set<string>();
      return candidates.filter((context: unknown) => {
        if (!isRecord(context) || typeof context.contextId !== "string") return false;
        for (const [key, field] of Object.entries(contextFilterFields)) {
          const values = filter[key];
          if (Array.isArray(values) && !values.includes(context[field])) return false;
        }
        if (filter.incognito !== undefined && filter.incognito !== context.incognito) return false;
        const documentId = typeof context.documentId === "string" ? context.documentId : undefined;
        if (seenContexts.has(context.contextId) || (documentId && seenDocuments.has(documentId)))
          return false;
        seenContexts.add(context.contextId);
        if (documentId) seenDocuments.add(documentId);
        return true;
      });
    });

    extendNamespace("runtime", {
      openOptionsPage: callApi("runtime.openOptionsPage"),
      getContexts,
      // ProfileExtensions is the sole source of committed install and update events.
      onInstalled: new ExtensionEvent("runtime.onInstalled"),
    });

    const i18nBase = chromeObj.i18n as Record<string, unknown> | undefined;
    if (!i18nBase || typeof i18nBase.getMessage !== "function") {
      extendNamespace("i18n", {
        getUILanguage: () => "en-US",
        getAcceptLanguages: (cb?: (langs: string[]) => void) => {
          const langs = ["en-US"];
          if (cb) queueMicrotask(() => cb(langs));
          return Promise.resolve(langs);
        },
        getMessage: (name: string) => name,
      });
    }

    extendNamespace("extension", {
      isAllowedFileSchemeAccess: callApi("extension.isAllowedFileSchemeAccess", {
        noop: true,
        defaultResponse: false,
      }),
      isAllowedIncognitoAccess: callApi("extension.isAllowedIncognitoAccess", {
        noop: true,
        defaultResponse: false,
      }),
      getViews: () => [],
    });
  }

  // Pass `bridge` directly via executeInMainWorld args so no non-configurable global leaks onto window.
  if (process.contextIsolated) {
    contextBridge.executeInMainWorld({ func: mainWorldScript, args: [bridge] });
  } else {
    mainWorldScript(bridge);
  }
}

// Native offscreen frames have context isolation disabled and already expose Chromium's
// runtime-only bindings. Never construct an IPC bridge in a non-isolated renderer frame.
if ((process.contextIsolated || process.type === "service-worker") && isExtensionContext()) {
  installExtensionApis();
}
