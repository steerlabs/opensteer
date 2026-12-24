import { appSdkMethods } from "./appSdkMethods.js";

export const appBridgePathPrefix = "/__opensteer";
export const appBridgeRequestHeader = "x-opensteer-app-request";
export const appBridgeTokenHeader = "x-opensteer-app-token";
export const appBridgeRpcMaxBytes = 256 * 1_024;
export const appBridgeErrorEventType = "opensteer-app:error";
export const appBridgeMockRpcEventType = "opensteer-app:mock-rpc";
export const appBridgeMockRpcResultType = "opensteer-app:mock-rpc-result";

export type AppUiNavigateTarget =
  | { readonly taskId: string }
  | { readonly tabId: string }
  | { readonly appId: string; readonly path?: string }
  | { readonly path: "/" }
  /** Another screen of the phone interface showing this page: the phone alone opens one. */
  | { readonly screen: string };

export type AppUiAction =
  | { readonly action: "navigate"; readonly target: AppUiNavigateTarget }
  /** Leave this page: the phone goes back from a screen; elsewhere nothing happens. */
  | { readonly action: "close" }
  | { readonly action: "open-request"; readonly requestId: string }
  | {
      readonly action: "draft-message";
      readonly taskId?: string;
      readonly text: string;
      readonly folder?: string;
    };

const taskIdPattern = /^thr_[0-9a-f-]{36}$/u;
const appIdPattern = /^app_[0-9a-f-]{36}$/u;
const requestIdPattern = /^req_[0-9a-f-]{36}$/u;
const draftTextMaxLength = 32_768;
const draftFolderMaxBytes = 1_024;
const windowsDrivePattern = /^[A-Za-z]:[\\/]/u;

const bidiControlCharacterPattern = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;

function hasControlCharacter(value: string): boolean {
  if (bidiControlCharacterPattern.test(value)) return true;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function sanitizeDraftFolder(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || hasControlCharacter(trimmed)) return null;
  if (new TextEncoder().encode(trimmed).byteLength > draftFolderMaxBytes) return null;
  const isAbs =
    trimmed.startsWith("/") || trimmed.startsWith("\\") || windowsDrivePattern.test(trimmed);
  if (isAbs) {
    const absSegments = trimmed.replaceAll("\\", "/").split("/");
    if (absSegments.some((segment) => segment === "." || segment === "..")) return null;
    return trimmed;
  }
  const parts = trimmed
    .replaceAll("\\", "/")
    .split("/")
    .filter((segment) => segment.length > 0);
  if (parts.length === 0 || parts.some((segment) => segment === "." || segment === "..")) {
    return null;
  }
  const normalized = parts.join("/");
  return new TextEncoder().encode(normalized).byteLength <= draftFolderMaxBytes ? normalized : null;
}

/** A path inside a page: as `PluginPagePathSchema` in the protocol, which this package can't import. */
function isPagePath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 1_024 &&
    /^\/(?![/\\])[^\s\\#\p{Cc}]*$/u.test(value) &&
    value
      .split("?", 1)[0]!
      .split("/")
      .every((segment) => segment !== "." && segment !== "..")
  );
}

// TabIdSchema accepts browser surface IDs (arbitrary non-control strings up to 512 chars).
function isValidTabId(value: string): boolean {
  if (value.length === 0 || value.length > 512 || value.trim().length === 0) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

/**
 * Parses a parent-shell UI action emitted by an app frame's bootstrap port or
 * mobile WebView. Refuses privileged routes (`/settings`, `/apps`, `/setup`) and
 * validates every ID strictly so untrusted app code cannot spoof navigation.
 */
export function appUiActionRequest(value: unknown): AppUiAction | null {
  if (!value || typeof value !== "object" || !("action" in value)) return null;
  const record = value as Record<string, unknown>;
  if (record.action === "navigate") {
    const target = record.target;
    if (!target || typeof target !== "object") return null;
    const t = target as Record<string, unknown>;
    if (typeof t.taskId === "string" && taskIdPattern.test(t.taskId))
      return { action: "navigate", target: { taskId: t.taskId } };
    if (typeof t.tabId === "string" && isValidTabId(t.tabId))
      return { action: "navigate", target: { tabId: t.tabId } };
    if (typeof t.appId === "string" && appIdPattern.test(t.appId)) {
      if (t.path === undefined) return { action: "navigate", target: { appId: t.appId } };
      return isPagePath(t.path)
        ? { action: "navigate", target: { appId: t.appId, path: t.path } }
        : null;
    }
    if (isPagePath(t.screen)) return { action: "navigate", target: { screen: t.screen } };
    if (t.path === "/") return { action: "navigate", target: { path: "/" } };
    return null;
  }
  if (record.action === "close") return { action: "close" };
  if (record.action === "open-request") {
    if (typeof record.requestId !== "string" || !requestIdPattern.test(record.requestId))
      return null;
    return { action: "open-request", requestId: record.requestId };
  }
  if (record.action === "draft-message") {
    const hasText = typeof record.text === "string";
    const folder = record.folder !== undefined ? sanitizeDraftFolder(record.folder) : undefined;
    if (record.folder !== undefined && folder === null) return null;
    if (!hasText && !folder) return null;
    const text = hasText ? (record.text as string).slice(0, draftTextMaxLength) : "";
    if (record.taskId !== undefined) {
      if (typeof record.taskId !== "string" || !taskIdPattern.test(record.taskId)) return null;
      return { action: "draft-message", taskId: record.taskId, text };
    }
    return { action: "draft-message", text, ...(folder ? { folder } : {}) };
  }
  return null;
}

export function appFrameErrorReport(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (record.type !== appBridgeErrorEventType || typeof record.message !== "string") return null;
  const trimmed = record.message.trim().slice(0, 500);
  return trimmed || null;
}

/**
 * Native theme tokens and quiet base styles injected into app frames, so
 * agent-built UIs match Opensteer's light and dark themes without duplicating
 * styles. All of it sits in the `opensteer` cascade layer, declared before any
 * of the app's CSS: whatever the app writes, unlayered or in its own layers,
 * wins over it whatever its specificity. The scrollbar is the shell's own:
 * thin, on a clear track. Its colour is set where a theme is, so a section
 * the app themes apart gets its own, and it is inherited below.
 */
export const appThemeTokensStyle = `<style data-opensteer-tokens>@layer opensteer{:root,[data-theme="dark"]{--os-bg:#0d0e11;--os-surface:#15171c;--os-surface-2:#1d2027;--os-border:rgba(255,255,255,.1);--os-text:#f2f4f8;--os-text-muted:#9aa1b2;--os-accent:#4f8cff;--os-accent-fg:#ffffff;--os-danger:#ef4444;--os-success:#22c55e;--os-warning:#f59e0b;--os-scrollbar:rgba(255,255,255,.18);--os-radius:10px;--os-font-sans:-apple-system,BlinkMacSystemFont,"Inter","Segoe UI",Roboto,sans-serif;--os-font-mono:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace}[data-theme="light"]{--os-bg:#f7f8fa;--os-surface:#ffffff;--os-surface-2:#eef1f6;--os-border:rgba(15,23,42,.12);--os-text:#111827;--os-text-muted:#5b6476;--os-accent:#2563eb;--os-accent-fg:#ffffff;--os-danger:#dc2626;--os-success:#16a34a;--os-warning:#d97706;--os-scrollbar:rgba(15,23,42,.2)}:root,[data-theme]{scrollbar-color:var(--os-scrollbar) transparent}*{scrollbar-width:thin}}</style>`;

/**
 * Inline runtime initializer embedded inside `prepareAppHtml`'s bootstrap IIFE.
 * Uses captured `port`, `apply`, `portPost`, `send`, `presses`, and `isActive`
 * from the bootstrap closure so app code cannot forge user activation or bypass
 * press counting.
 */
export function appSdkBootstrapSnippet(options: {
  readonly available: boolean;
  readonly mockBridge?: boolean;
  readonly bridgeToken?: string;
}): string {
  const available = options.available ? "true" : "false";
  const mockBridge = options.mockBridge ? "true" : "false";
  const bridgeToken = JSON.stringify(options.bridgeToken ?? "");
  return `
  const apiAvailable=${available};
  const mockBridge=${mockBridge};
  const nativeFetch=typeof window.fetch==='function'?window.fetch.bind(window):null;
  const NativeEventSource=typeof EventSource==='function'?EventSource:null;
  const rpcPrefix='${appBridgePathPrefix}';
  const rpcHeader='${appBridgeRequestHeader}';
  const rpcTokenHeader='${appBridgeTokenHeader}';
  const rpcToken=${bridgeToken};
  let mockSeq=0;
  const mockPending=new Map();
  if(mockBridge){
    addEventListener('message',e=>{
      const d=apply(eventData,e,[]);
      if(apply(eventSource,e,[])!==around||!d||d.type!=='${appBridgeMockRpcResultType}')return;
      apply(stop,e,[]);
      const entry=mockPending.get(d.id);
      if(!entry)return;
      mockPending.delete(d.id);
      if(d.ok)entry.resolve(d.result);
      else{const err=new Error(d.error?.message||'Request failed');err.code=d.error?.code||'error';if(d.error?.reason)err.reason=d.error.reason;if(d.error?.next)err.next=d.error.next;entry.reject(err)}
    },true);
  }
  const invokeMock=(kind,payload)=>new Promise((resolve,reject)=>{
    const id=++mockSeq;
    mockPending.set(id,{resolve,reject});
    send({type:'${appBridgeMockRpcEventType}',id,kind,payload});
  });
  const callApi=async(method,params,opts)=>{
    const envelope={
      method,
      params:params??{},
      ...(opts?.idempotencyKey?{idempotencyKey:opts.idempotencyKey}:{}),
      ...(opts?.idempotencyStep?{idempotencyStep:opts.idempotencyStep}:{}),
    };
    if(mockBridge)return invokeMock('rpc',envelope);
    if(!apiAvailable||!nativeFetch){
      const err=new Error('Opensteer App API requires an isolated app origin.');
      err.code='unavailable';
      throw err;
    }
    const res=await nativeFetch(rpcPrefix+'/api/rpc',{
      method:'POST',
      credentials:'same-origin',
      headers:{'content-type':'application/json',[rpcHeader]:'1',...(rpcToken?{[rpcTokenHeader]:rpcToken}:{})},
      body:JSON.stringify(envelope)
    });
    const body=await res.json().catch(()=>null);
    if(!res.ok||!body||body.ok!==true){
      const err=new Error(body?.error?.message||('Opensteer API failed ('+res.status+')'));
      err.code=body?.error?.code||'error';
      if(body?.error?.reason)err.reason=body.error.reason;
      if(body?.error?.next)err.next=body.error.next;
      throw err;
    }
    return body.result;
  };
  const infoApi=async()=>{
    if(mockBridge)return invokeMock('info',{});
    const unavailable={available:false,theme:document.documentElement.dataset.theme||'dark'};
    if(!apiAvailable||!nativeFetch)return unavailable;
    const res=await nativeFetch(rpcPrefix+'/api/info',{method:'GET',credentials:'same-origin',headers:{[rpcHeader]:'1',...(rpcToken?{[rpcTokenHeader]:rpcToken}:{})}});
    return res.ok?res.json():unavailable;
  };
  ${appSdkMethods}
  let sse=null;
  let eventQuery='';
  const subs=new Set();
  const syncSse=()=>{
    if(!apiAvailable||mockBridge||!NativeEventSource)return;
    const kinds=[...subs].some(sub=>!sub.kinds)?'*':[...new Set([...subs].flatMap(sub=>[...sub.kinds]))].sort().join(',');
    if(kinds===eventQuery)return;
    sse?.close();
    sse=null;
    eventQuery=kinds;
    if(!kinds)return;
    const query='?kinds='+encodeURIComponent(kinds)+(rpcToken?'&token='+encodeURIComponent(rpcToken):'');
    sse=new NativeEventSource(rpcPrefix+'/api/events'+query,{withCredentials:true});
    sse.addEventListener('changed',ev=>{
      let data=null;try{data=JSON.parse(ev.data)}catch{return}
      const kinds=Array.isArray(data?.kinds)?data.kinds:[];
      for(const sub of subs){
        if(!sub.kinds||kinds.some(k=>sub.kinds.has(k))){try{sub.fn(data)}catch{}}
      }
    });
  };
  const subscribeApi=(kindsOrFn,maybeFn)=>{
    const fn=typeof kindsOrFn==='function'?kindsOrFn:maybeFn;
    if(typeof fn!=='function')return()=>{};
    const kinds=Array.isArray(kindsOrFn)?new Set(kindsOrFn):null;
    const sub={kinds,fn};
    subs.add(sub);
    syncSse();
    return()=>{
      subs.delete(sub);
      syncSse();
    };
  };
  const uiPressAction=(payload)=>{
    if(native()){send(payload);return true}
    if(!port||!uiActionsAllowed)return false;
    if(!(isActive?apply(isActive,activation,[]):false)&&spent===presses)return false;
    if(spent===presses)return false;
    spent=presses;
    apply(portPost,port,[payload]);return true;
  };
  const themeListeners=new Set();
  addEventListener('opensteer:theme',ev=>{
    const t=ev?.detail?.theme;
    if(t==='light'||t==='dark'){for(const cb of themeListeners){try{cb(t)}catch{}}}
  });
  let lastErrorReported='';
  const reportErr=msg=>{
    const text=String(msg||'').trim().slice(0,500);
    if(!text||text===lastErrorReported)return;
    lastErrorReported=text;
    send({type:'${appBridgeErrorEventType}',message:text});
  };
  addEventListener('error',e=>reportErr(e?.error?.message||e?.message||'Runtime error'));
  addEventListener('unhandledrejection',e=>reportErr(e?.reason?.message||String(e?.reason||'Unhandled rejection')));
  const at=o=>o?.deviceId?{deviceId:String(o.deviceId)}:{};
  const sdk=Object.freeze({
    version:1,
    available:apiAvailable||mockBridge,
    info:infoApi,
    call:sdkCall,
    subscribe:subscribeApi,
    tools:Object.freeze({
      list:()=>callApi('home.tools.list',{}),
      call:(name,input={},o)=>callApi('tools.call',{name,input,...at(o)},o),
    }),
    plugins:Object.freeze({
      call:(pluginId,tool,input={},o)=>callApi('plugins.call',{pluginId:String(pluginId),tool:String(tool),input,...at(o)},o),
      onChanged:(pluginId,fn)=>subscribeApi(['plugin:'+String(pluginId)],fn),
    }),
    home:Object.freeze({tools:Object.freeze({
      list:()=>callApi('home.tools.list',{}),
      call:homeTool,
    })}),
    tasks:Object.freeze({
      list:(p)=>sdkCall('tasks.list',p),
      get:(taskId,p)=>sdkCall('tasks.get',{...p,taskId}),
      draft:(input)=>uiPressAction({action:'draft-message',...(input||{})}),
      create:(p,o)=>sdkCall('tasks.create',p,o),
      send:(taskId,p,o)=>sdkCall('tasks.send',{...p,taskId},o),
      update:(taskId,p,o)=>sdkCall('tasks.update',{...p,taskId},o),
      interrupt:(taskId,o)=>sdkCall('tasks.interrupt',{taskId},o),
    }),
    requests:Object.freeze({
      list:(p)=>sdkCall('requests.list',p),
    }),
    connections:Object.freeze({
      list:()=>callApi('connections.list',{}),
      activity:(connectionId,p)=>callApi('connections.activity',{...(p||{}),connectionId}),
    }),
    tabs:Object.freeze({
      list:(p)=>sdkCall('tabs.list',p),
      open:(target,o)=>sdkCall('tabs.open',{target},o),
      close:(tabIds,o)=>sdkCall('tabs.close',{tabIds},o),
      organize:(p,o)=>sdkCall('tabs.organize',p,o),
    }),
    apps:Object.freeze({
      list:(p)=>sdkCall('apps.list',p),
    }),
    automations:Object.freeze({
      list:(p)=>sdkCall('automations.list',p),
    }),
    kv:Object.freeze({
      get:(key)=>callApi('kv.get',{key}),
      set:(key,value)=>callApi('kv.set',{key,value}),
      delete:(key)=>callApi('kv.delete',{key}),
      list:(prefix)=>callApi('kv.list',prefix?{prefix}:{}),
    }),
    ui:Object.freeze({
      get theme(){return document.documentElement.dataset.theme==='light'?'light':'dark'},
      onTheme:(cb)=>{if(typeof cb!=='function')return()=>{};themeListeners.add(cb);return()=>themeListeners.delete(cb)},
      navigate:(target)=>uiPressAction({action:'navigate',target}),
      openRequest:(requestId)=>uiPressAction({action:'open-request',requestId}),
      draftMessage:(input)=>uiPressAction({action:'draft-message',...(input||{})}),
      openLink:(url)=>{const href=departure(String(url||''),location.href);if(href)leave(href,false)},
      close:()=>uiPressAction({action:'close'}),
    }),
  });
  Object.defineProperty(window,'opensteer',{value:sdk,writable:false,configurable:false,enumerable:true});
`;
}

/** Served at `/__opensteer/sdk.js` for explicit `<script src="/__opensteer/sdk.js">` loaders. */
export const appSdkStandaloneJs = `/* Opensteer App SDK v1 — initialized automatically on window.opensteer in Opensteer app frames. */
export const opensteer = typeof window !== "undefined" ? window.opensteer : undefined;
export default opensteer;
`;

/** Served at `/__opensteer/sdk.d.ts` for agents and editors authoring Opensteer Apps. */
export const appSdkDts = `// Opensteer App SDK v1 — available globally on window.opensteer inside Opensteer Apps.
export type OpensteerTheme = "light" | "dark";
/**
 * "plugin": this page’s own plugin said its data changed. "plugin:<id>": on a phone interface's
 * screen, that plugin did (plugins.onChanged subscribes to it).
 */
export type OpensteerEventKind =
  | "tasks"
  | "tabs"
  | "requests"
  | "apps"
  | "automations"
  | "connections"
  | "kv"
  | "plugin"
  | \`plugin:\${string}\`;

export interface OpensteerAppInfo {
  readonly available: boolean;
  readonly appId?: string;
  readonly name?: string;
  readonly version?: number;
  readonly latestVersion?: number;
  readonly connectionAvailable?: boolean;
  readonly theme: OpensteerTheme;
}

export interface OpensteerTaskSummary {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly done: boolean;
  readonly accessMode: "approval-required" | "auto-accept-edits" | "auto" | "full-access";
  readonly folder: string | null;
  /** The person's group it is listed in. */
  readonly groupId: string | null;
  readonly icon: string | null;
  readonly color: string;
  readonly pendingRequestCount: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface OpensteerTaskMessage {
  readonly id: string;
  readonly role: string;
  readonly text: string;
  readonly createdAt: string;
}

export interface OpensteerTaskDetail {
  readonly task: OpensteerTaskSummary;
  readonly messages: readonly OpensteerTaskMessage[];
}

export interface OpensteerRequestSummary {
  readonly id: string;
  /** The task that asked; null when a connected agent asked from its own direct work. */
  readonly threadId: string | null;
  /** The connected agent that asked, when it did (see connections.list). */
  readonly connectionId?: string;
  readonly kind: string;
  readonly status: string;
  readonly title: string;
  readonly createdAt: string;
}

/** A connected agent (or chat) as the Home stores it. Facts only; no live "working now" state. */
export interface OpensteerConnectionSummary {
  readonly id: string;
  /** The connection's label. */
  readonly name: string;
  /** The name the client gave itself: self-asserted, not proof of identity. */
  readonly client: string;
  /** The Home recorded a verified identity when the person approved it. */
  readonly verified: boolean;
  /** Where it stands: "active" or "paused" (ended connections are not listed). */
  readonly state: string;
  readonly connectedAt: string;
  /** When its newest direct operation was admitted; null when it has none. */
  readonly lastOperationAt: string | null;
}

/** One direct operation a connected agent asked the Home to perform. */
export interface OpensteerConnectionOperation {
  readonly id: string;
  /** The tool it called, e.g. "browser_use". */
  readonly tool: string;
  readonly effect: "read" | "write";
  readonly target: {
    /** What it was granted to act on: "browser-profile", "computer-app", "plugin", "device". */
    readonly kind: string;
    readonly name: string;
    /** The device it ran on, by name; null when none. */
    readonly device: string | null;
  };
  /** "admitted", "pending", "approved", "refused", "handed-off", "completed", "failed" or "unknown". */
  readonly state: string;
  /** "completed", "failed", "refused" or "unknown" once settled; null before. */
  readonly outcome: string | null;
  /** Who allowed it ("person", "full-access", "structural-read", ...) or "refused"; null while undecided. */
  readonly decidedBy: string | null;
  /** The Request that asked the person about it, if any (open it with ui.openRequest). */
  readonly requestId: string | null;
  readonly at: string;
  readonly endedAt: string | null;
}

export interface OpensteerTabSummary {
  readonly tabId: string;
  readonly kind: string;
  readonly title: string;
  readonly url?: string;
  readonly appId?: string;
  readonly groupId?: string | null;
}

export interface OpensteerAppSummary {
  readonly appId: string;
  readonly name: string;
  readonly kind: "html" | "server";
  readonly state: string;
  readonly version: number;
}

export interface OpensteerKvEntry {
  readonly key: string;
  readonly value: unknown;
  readonly updatedAt: string;
}

export interface OpensteerChangeEvent {
  readonly kinds: readonly OpensteerEventKind[];
  readonly at: string;
}

export interface OpensteerCommandReceipt {
  readonly status: string;
  readonly requestId?: string;
  readonly next?: string;
}

/**
 * What a call of this plugin's own tool answers, a read and a write alike: "completed" with the
 * tool's value; "refused" (with its code) or "failed" with the reason; "unknown" when it may have
 * taken effect (nothing retries it; read before acting again); "pending" while it runs or waits
 * for the person (call again with the same idempotencyKey for its outcome).
 */
export type OpensteerToolResult =
  | { readonly status: "completed"; readonly value: unknown }
  | { readonly status: "refused"; readonly code: string; readonly reason: string }
  | { readonly status: "failed" | "unknown" | "pending"; readonly reason: string };

export interface OpensteerSdk {
  readonly version: 1;
  readonly available: boolean;
  info(): Promise<OpensteerAppInfo>;
  call<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    options?: { readonly idempotencyKey?: string },
  ): Promise<T>;
  subscribe(
    kindsOrListener: readonly OpensteerEventKind[] | ((event: OpensteerChangeEvent) => void),
    listener?: (event: OpensteerChangeEvent) => void,
  ): () => void;
  readonly tools: {
    /** Compatibility alias for home.tools.list(). */
    list(): Promise<{ readonly tools: readonly { readonly name: string; readonly title?: string; readonly description?: string; readonly inputSchema: unknown }[] }>;
    /**
     * Calls a tool declared by this plugin as the owner, even without a connection; answers as the
     * owner's plugins.call does. \`deviceId\` names the computer that answers, needed only while this
     * plugin is on several: without it the call is refused with their names and IDs.
     */
    call(name: string, input?: Record<string, unknown>, options?: { readonly idempotencyKey?: string; readonly deviceId?: string }): Promise<OpensteerToolResult>;
  };
  /**
   * On a phone interface's screen only: any plugin of the person's. A screen has no tools,
   * home.tools, kv or connections of its own.
   */
  readonly plugins: {
    /** Calls a plugin's tool as the person; answers as tools.call does. "unknown" is never retried. */
    call(pluginId: string, tool: string, input?: Record<string, unknown>, options?: { readonly idempotencyKey?: string; readonly deviceId?: string }): Promise<OpensteerToolResult>;
    /** Calls the listener each time the plugin says its data changed; read again then. */
    onChanged(pluginId: string, listener: (event: OpensteerChangeEvent) => void): () => void;
  };
  readonly home: {
    readonly tools: {
      list(): ReturnType<OpensteerSdk["tools"]["list"]>;
      /** Calls a Home tool under this plugin's connection grant and mode. */
      call(name: string, input?: Record<string, unknown>, options?: { readonly idempotencyKey?: string }): Promise<unknown>;
    };
  };
  readonly tasks: {
    list(params?: {
      readonly limit?: number;
      readonly includeDone?: boolean;
      readonly query?: string;
      readonly folder?: string;
      readonly groupId?: string;
    }): Promise<{ readonly tasks: readonly OpensteerTaskSummary[] }>;
    get(
      taskId: string,
      params?: { readonly limit?: number },
    ): Promise<OpensteerTaskDetail>;
    /** Requires a user click/press. Opens Opensteer's native composer prefilled with optional folder and/or text. */
    draft(input?: {
      readonly taskId?: string;
      readonly text?: string;
      readonly folder?: string;
    }): boolean;
    /** Creates a Supervised task in Agent home, subject to the plugin connection's mode. */
    create(
      params: {
        readonly message: string;
        readonly title?: string;
        readonly folder?: string;
        readonly groupId?: string;
      },
      options?: { readonly idempotencyKey?: string },
    ): Promise<{ readonly task: OpensteerTaskSummary } | OpensteerCommandReceipt>;
    /** Sends a message through the Home command door using the plugin's connection. */
    send(
      taskId: string,
      params: { readonly text: string },
      options?: { readonly idempotencyKey?: string },
    ): Promise<{ readonly accepted: true } | OpensteerCommandReceipt>;
    /** Updates the title, done state, icon or group (null for none) through the command door. */
    update(
      taskId: string,
      params: {
        readonly title?: string;
        readonly done?: boolean;
        readonly icon?: string | null;
        readonly groupId?: string | null;
      },
      options?: { readonly idempotencyKey?: string },
    ): Promise<{ readonly task: OpensteerTaskSummary } | OpensteerCommandReceipt>;
    interrupt(
      taskId: string,
      options?: { readonly idempotencyKey?: string },
    ): Promise<{ readonly interrupted: boolean } | OpensteerCommandReceipt>;
  };
  readonly requests: {
    /** Read-only list of pending requests waiting on you. Use ui.openRequest(id) to open Trusted Chrome. */
    list(params?: {
      readonly status?: "pending";
      readonly taskId?: string;
      readonly limit?: number;
    }): Promise<{ readonly requests: readonly OpensteerRequestSummary[] }>;
  };
  /** Read-only. Answer an agent's Request with ui.openRequest(id); stop or disconnect agents in Opensteer. */
  readonly connections: {
    /** The owner's standing connected agents (revoked, expired and removed ones are left out). */
    list(): Promise<{ readonly connections: readonly OpensteerConnectionSummary[] }>;
    /** One connection's direct operations, newest first, 50 per page. Pass nextBefore as before for older ones. */
    activity(
      connectionId: string,
      params?: { readonly before?: string },
    ): Promise<{
      readonly operations: readonly OpensteerConnectionOperation[];
      readonly nextBefore: string | null;
    }>;
  };
  readonly tabs: {
    list(params?: { readonly kind?: string }): Promise<{ readonly tabs: readonly OpensteerTabSummary[] }>;
    open(
      target: { readonly kind: "app"; readonly appId: string } | { readonly kind: "url"; readonly url: string },
      options?: { readonly idempotencyKey?: string },
    ): Promise<{ readonly tab: OpensteerTabSummary } | OpensteerCommandReceipt>;
    close(
      tabIds: readonly string[],
      options?: { readonly idempotencyKey?: string },
    ): Promise<{ readonly closed: number } | OpensteerCommandReceipt>;
    organize(
      params: Record<string, unknown>,
      options?: { readonly idempotencyKey?: string },
    ): Promise<Record<string, unknown>>;
  };
  readonly apps: {
    list(params?: { readonly query?: string }): Promise<{ readonly apps: readonly OpensteerAppSummary[] }>;
  };
  readonly automations: {
    list(): Promise<{ readonly automations: readonly Record<string, unknown>[] }>;
  };
  /** Private plugin storage. Available on isolated origins. */
  readonly kv: {
    get(key: string): Promise<{ readonly entry: OpensteerKvEntry | null }>;
    set(key: string, value: unknown): Promise<{ readonly entry: OpensteerKvEntry }>;
    delete(key: string): Promise<{ readonly deleted: boolean }>;
    list(prefix?: string): Promise<{ readonly entries: readonly OpensteerKvEntry[] }>;
  };
  readonly ui: {
    readonly theme: OpensteerTheme;
    onTheme(listener: (theme: OpensteerTheme) => void): () => void;
    navigate(
      target:
        | { readonly taskId: string }
        | { readonly tabId: string }
        | { readonly appId: string; readonly path?: string }
        | { readonly path: "/" }
        /** On the phone: another screen of this interface, at a path. */
        | { readonly screen: string },
    ): boolean;
    /** On the phone: go back from this screen. */
    close(): boolean;
    /** Requires a user click/press. Opens Trusted Chrome to answer a Request. */
    openRequest(requestId: string): boolean;
    /** Requires a user click/press. Prefills Opensteer's native composer for a new or existing task. */
    draftMessage(input: {
      readonly taskId?: string;
      readonly text?: string;
      readonly folder?: string;
    }): boolean;
    openLink(url: string): void;
  };
}

declare global {
  interface Window {
    readonly opensteer: OpensteerSdk;
  }
}
`;
