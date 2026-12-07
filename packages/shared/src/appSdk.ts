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
  | { readonly appId: string }
  | { readonly path: "/" };

export type AppUiAction =
  | { readonly action: "navigate"; readonly target: AppUiNavigateTarget }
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
    if (typeof t.appId === "string" && appIdPattern.test(t.appId))
      return { action: "navigate", target: { appId: t.appId } };
    if (t.path === "/") return { action: "navigate", target: { path: "/" } };
    return null;
  }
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
 * Lightweight native theme tokens injected into app frames so agent-built UIs
 * match Opensteer's light and dark themes automatically without duplicating styles.
 */
export const appThemeTokensStyle = `<style data-opensteer-tokens>:root,[data-theme="dark"]{--os-bg:#0d0e11;--os-surface:#15171c;--os-surface-2:#1d2027;--os-border:rgba(255,255,255,.1);--os-text:#f2f4f8;--os-text-muted:#9aa1b2;--os-accent:#4f8cff;--os-accent-fg:#ffffff;--os-danger:#ef4444;--os-success:#22c55e;--os-warning:#f59e0b;--os-radius:10px;--os-font-sans:-apple-system,BlinkMacSystemFont,"Inter","Segoe UI",Roboto,sans-serif;--os-font-mono:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace}[data-theme="light"]{--os-bg:#f7f8fa;--os-surface:#ffffff;--os-surface-2:#eef1f6;--os-border:rgba(15,23,42,.12);--os-text:#111827;--os-text-muted:#5b6476;--os-accent:#2563eb;--os-accent-fg:#ffffff;--os-danger:#dc2626;--os-success:#16a34a;--os-warning:#d97706}</style>`;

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
    if(mockBridge)return invokeMock('rpc',{method,params:params??{},idempotencyKey:opts?.idempotencyKey});
    if(!apiAvailable||!nativeFetch){
      const err=new Error('Opensteer App API requires an isolated app origin.');
      err.code='unavailable';
      throw err;
    }
    const res=await nativeFetch(rpcPrefix+'/api/rpc',{
      method:'POST',
      credentials:'same-origin',
      headers:{'content-type':'application/json',[rpcHeader]:'1',...(rpcToken?{[rpcTokenHeader]:rpcToken}:{})},
      body:JSON.stringify({method,params:params??{},...(opts?.idempotencyKey?{idempotencyKey:opts.idempotencyKey}:{})})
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
    if(!apiAvailable||!nativeFetch)return{available:false,access:'none',stale:false,theme:document.documentElement.dataset.theme||'dark'};
    const res=await nativeFetch(rpcPrefix+'/api/info',{method:'GET',credentials:'same-origin',headers:{[rpcHeader]:'1',...(rpcToken?{[rpcTokenHeader]:rpcToken}:{})}});
    if(!res.ok)return{available:false,access:'none',stale:false,theme:document.documentElement.dataset.theme||'dark'};
    return res.json();
  };
  let sse=null;
  const subs=new Set();
  const ensureSse=()=>{
    if(sse||!apiAvailable||mockBridge||!NativeEventSource)return;
    sse=new NativeEventSource(rpcPrefix+'/api/events'+(rpcToken?'?token='+encodeURIComponent(rpcToken):''),{withCredentials:true});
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
    ensureSse();
    return()=>{
      subs.delete(sub);
      if(subs.size===0&&sse){sse.close();sse=null}
    };
  };
  const uiPressAction=(payload)=>{
    if(native()){send(payload);return true}
    if(!(isActive?apply(isActive,activation,[]):false)&&spent===presses)return false;
    if(spent===presses)return false;
    spent=presses;
    if(port){apply(portPost,port,[payload]);return true}
    return false;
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
  const sdk=Object.freeze({
    version:1,
    available:apiAvailable||mockBridge,
    info:infoApi,
    call:callApi,
    subscribe:subscribeApi,
    tasks:Object.freeze({
      list:(p)=>callApi('tasks.list',p),
      get:(taskId,p)=>callApi('tasks.get',{...(p||{}),taskId}),
      draft:(input)=>uiPressAction({action:'draft-message',...(input||{})}),
      create:(p,o)=>callApi('tasks.create',p,o),
      send:(taskId,p,o)=>callApi('tasks.send',{...(p||{}),taskId},o),
      update:(taskId,p,o)=>callApi('tasks.update',{...(p||{}),taskId},o),
      interrupt:(taskId,o)=>callApi('tasks.interrupt',{taskId},o),
    }),
    requests:Object.freeze({
      list:(p)=>callApi('requests.list',p),
    }),
    connections:Object.freeze({
      list:()=>callApi('connections.list',{}),
      activity:(connectionId,p)=>callApi('connections.activity',{...(p||{}),connectionId}),
    }),
    tabs:Object.freeze({
      list:(p)=>callApi('tabs.list',p),
      open:(target,o)=>callApi('tabs.open',{target},o),
      close:(tabIds,o)=>callApi('tabs.close',{tabIds},o),
      organize:(p,o)=>callApi('tabs.organize',p,o),
    }),
    apps:Object.freeze({
      list:(p)=>callApi('apps.list',p),
    }),
    automations:Object.freeze({
      list:(p)=>callApi('automations.list',p),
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
export type OpensteerAppAccess = "none" | "read" | "read-write";
export type OpensteerTheme = "light" | "dark";
export type OpensteerEventKind =
  | "tasks"
  | "tabs"
  | "requests"
  | "apps"
  | "automations"
  | "connections"
  | "kv";

export interface OpensteerAppInfo {
  readonly available: boolean;
  readonly appId?: string;
  readonly name?: string;
  readonly version?: number;
  readonly latestVersion?: number;
  readonly access: OpensteerAppAccess;
  readonly approvedVersion?: number | null;
  readonly stale: boolean;
  readonly theme: OpensteerTheme;
}

export interface OpensteerTaskSummary {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly done: boolean;
  readonly accessMode: "approval-required" | "auto-accept-edits" | "auto" | "full-access";
  readonly folder: string | null;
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
    /** What it was granted to act on: "browser-profile", "chrome-tabs", "computer-app", "plugin", "device". */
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
  readonly tasks: {
    list(params?: {
      readonly limit?: number;
      readonly includeDone?: boolean;
      readonly query?: string;
      readonly folder?: string;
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
    /** Creates an approval-required task (optional relative folder inside Agent home). Requires read-write grant. */
    create(
      params: { readonly message: string; readonly title?: string; readonly folder?: string },
      options?: { readonly idempotencyKey?: string },
    ): Promise<{ readonly task: OpensteerTaskSummary }>;
    /** Sends a message to an approval-required task. For full-access tasks, call ui.draftMessage(). */
    send(
      taskId: string,
      params: { readonly text: string },
      options?: { readonly idempotencyKey?: string },
    ): Promise<{ readonly accepted: true }>;
    /** Updates display fields (title, done, icon) only. Requires read-write grant. */
    update(
      taskId: string,
      params: {
        readonly title?: string;
        readonly done?: boolean;
        readonly icon?: string | null;
      },
      options?: { readonly idempotencyKey?: string },
    ): Promise<{ readonly task: OpensteerTaskSummary }>;
    interrupt(
      taskId: string,
      options?: { readonly idempotencyKey?: string },
    ): Promise<{ readonly interrupted: boolean }>;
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
    ): Promise<{ readonly tab: OpensteerTabSummary }>;
    close(
      tabIds: readonly string[],
      options?: { readonly idempotencyKey?: string },
    ): Promise<{ readonly closed: number }>;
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
  /** Per-app private cross-device KV store (available on isolated origins without API approval). */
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
        | { readonly appId: string }
        | { readonly path: "/" },
    ): boolean;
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
