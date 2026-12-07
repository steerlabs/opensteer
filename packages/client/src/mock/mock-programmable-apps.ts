import {
  type AgentOperationView,
  type App,
  type AppApiAccess,
  type AppApiGrantAccess,
  type AppId,
  type AppUiSlot,
  type AppVersionSummary,
  type UiSurfaceBinding,
} from "@opensteer/core";
import type { AgentConnection } from "@opensteer/protocol";
import { prepareAppHtml, type AppTheme } from "@opensteer/shared/appFrame";
import { HostClientRequestError, type HostSnapshot } from "../host/client.js";

export const mockLinkedInRoomAppId = "app_10000000-0000-4000-8000-000000000005" as AppId;

interface StoredVersion {
  readonly version: number;
  readonly kind: "html" | "server";
  readonly fileCount: number | null;
  readonly sizeBytes: number | null;
  apiAccess: AppApiAccess;
  readonly createdAt: string;
}

interface KvRow {
  readonly key: string;
  readonly value: unknown;
  readonly updatedAt: string;
}

function mockHtmlForApp(app: App, version: number): string {
  if (app.appId === mockLinkedInRoomAppId) {
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>LinkedIn Room (v${version})</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; padding: 16px; background: var(--os-bg); color: var(--os-text); font: 14px/1.45 var(--os-font-sans); }
    .hdr { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 14px; }
    .hdr h1 { margin: 0; font-size: 16px; font-weight: 600; }
    .pill { font-size: 11px; padding: 2px 8px; border-radius: 999px; border: 1px solid var(--os-border); background: var(--os-surface-2); color: var(--os-text-muted); }
    .card { background: var(--os-surface); border: 1px solid var(--os-border); border-radius: var(--os-radius); padding: 12px; margin-bottom: 12px; }
    .card h2 { margin: 0 0 8px; font-size: 12px; text-transform: uppercase; letter-spacing: .04em; color: var(--os-text-muted); }
    textarea, input { width: 100%; background: var(--os-surface-2); color: var(--os-text); border: 1px solid var(--os-border); border-radius: 8px; padding: 8px; font: inherit; }
    button { background: var(--os-accent); color: var(--os-accent-fg); border: 0; border-radius: 8px; padding: 6px 12px; font: 13px/1.2 var(--os-font-sans); font-weight: 500; cursor: pointer; }
    button.ghost { background: var(--os-surface-2); color: var(--os-text); border: 1px solid var(--os-border); }
    .row { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 7px 8px; border-radius: 8px; cursor: pointer; }
    .row:hover { background: var(--os-surface-2); }
    .muted { color: var(--os-text-muted); font-size: 12px; }
    .actions { display: flex; gap: 8px; margin-top: 8px; flex-wrap: wrap; }
  </style>
</head>
<body>
  <div class="hdr">
    <h1>LinkedIn Room <span class="muted">v${version}</span></h1>
    <span id="access-pill" class="pill">Checking API…</span>
  </div>
  <div class="card">
    <h2>Room instructions &amp; notes (synced KV)</h2>
    <textarea id="notes" rows="3" placeholder="Tone guidelines, target topics, saved hooks…"></textarea>
    <div class="actions">
      <button id="save-notes">Save notes</button>
      <button id="draft-btn" class="ghost">Draft post in Opensteer</button>
      <span id="notes-status" class="muted"></span>
    </div>
  </div>
  <div class="card">
    <h2>Tasks</h2>
    <div id="tasks-box" class="muted">Loading…</div>
  </div>
  <div class="card">
    <h2>Open tabs</h2>
    <div id="tabs-box" class="muted">Loading…</div>
  </div>
  <script>
    (async () => {
      const os = window.opensteer;
      const pill = document.getElementById('access-pill');
      const notesEl = document.getElementById('notes');
      const notesStatus = document.getElementById('notes-status');
      const tasksBox = document.getElementById('tasks-box');
      const tabsBox = document.getElementById('tabs-box');

      try {
        const saved = await os.kv.get('room:notes');
        if (saved?.entry?.value) notesEl.value = String(saved.entry.value);
      } catch {}

      document.getElementById('save-notes').addEventListener('click', async () => {
        await os.kv.set('room:notes', notesEl.value);
        notesStatus.textContent = 'Saved';
        setTimeout(() => { notesStatus.textContent = ''; }, 1500);
      });

      document.getElementById('draft-btn').addEventListener('click', () => {
        const prompt = notesEl.value.trim()
          ? 'Using these LinkedIn room notes:\\n' + notesEl.value.trim() + '\\n\\nDraft a concise post:'
          : 'Draft a LinkedIn post summarizing our latest launch update.';
        os.ui.draftMessage({ text: prompt });
      });

      const info = await os.info();
      pill.textContent = info.stale
        ? 'v' + info.version + ' needs approval'
        : info.access === 'read-write'
          ? 'Read & work'
          : info.access === 'read'
            ? 'Read only'
            : 'API Off';

      if (info.access === 'none') {
        tasksBox.textContent = 'Enable Read or Read & work in Opensteer API access controls to load your live tasks.';
        tabsBox.textContent = 'Enable Read access to list open tabs.';
        return;
      }

      const [tasksRes, tabsRes] = await Promise.all([os.tasks.list({ limit: 12 }), os.tabs.list()]);
      tasksBox.innerHTML = '';
      if (!tasksRes.tasks.length) {
        tasksBox.textContent = 'No open tasks yet.';
      } else {
        for (const task of tasksRes.tasks) {
          const row = document.createElement('div');
          row.className = 'row';
          row.innerHTML = '<span></span><span class="muted"></span>';
          row.children[0].textContent = task.title;
          row.children[1].textContent = task.status;
          row.addEventListener('click', () => os.ui.navigate({ taskId: task.id }));
          tasksBox.appendChild(row);
        }
      }
      tabsBox.innerHTML = '';
      if (!tabsRes.tabs.length) {
        tabsBox.textContent = 'No open tabs.';
      } else {
        for (const tab of tabsRes.tabs) {
          const row = document.createElement('div');
          row.className = 'row';
          row.innerHTML = '<span></span><span class="muted"></span>';
          row.children[0].textContent = tab.title;
          row.children[1].textContent = tab.kind;
          row.addEventListener('click', () => os.ui.navigate({ tabId: tab.tabId }));
          tabsBox.appendChild(row);
        }
      }
    })();
  </script>
</body>
</html>`;
  }
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${app.name}</title>
  <style>body{margin:0;padding:20px;background:var(--os-bg);color:var(--os-text);font:14px/1.5 var(--os-font-sans)}h1{margin:0 0 8px;font-size:16px}p{margin:0;color:var(--os-text-muted)}</style>
</head>
<body>
  <h1>${app.name} (v${version})</h1>
  <p>Static Opensteer app preview.</p>
</body>
</html>`;
}

/**
 * A task as an app may see it: one of the owner's listed tasks, never a connected agent's session
 * task, which reads exactly as a task that does not exist (as the Home's bridge does).
 */
function appVisible(thread: HostSnapshot["threads"][number]): boolean {
  return thread.listed !== false && !thread.externalWork;
}

function appTask(
  threads: HostSnapshot["threads"],
  taskId: string,
): HostSnapshot["threads"][number] {
  const thread = threads.find((t) => t.id === taskId);
  if (!thread || !appVisible(thread))
    throw new HostClientRequestError({
      code: "not_found",
      status: 404,
      message: "Task not found.",
    });
  return thread;
}

export class MockProgrammableApps {
  readonly #versions = new Map<AppId, StoredVersion[]>();
  readonly #surfaces = new Map<AppUiSlot, UiSurfaceBinding>();
  readonly #kv = new Map<AppId, Map<string, KvRow>>();

  seed(apps: readonly App[], nowIso: string): App[] {
    this.#versions.clear();
    this.#surfaces.clear();
    this.#kv.clear();
    return apps.map((app) => {
      const count = Math.max(1, app.version);
      const history: StoredVersion[] = [];
      for (let v = 1; v <= count; v++) {
        history.push({
          version: v,
          kind: app.kind,
          fileCount: app.bundleFileCount ?? (app.kind === "html" ? 1 : null),
          sizeBytes: app.kind === "html" ? 2048 + v * 512 : null,
          apiAccess: "none",
          createdAt: nowIso,
        });
      }
      this.#versions.set(app.appId, history);
      return this.decorate(app);
    });
  }

  decorate(app: App): App {
    const history = this.#versions.get(app.appId) ?? [];
    const latestVersion = history.length ? Math.max(...history.map((v) => v.version)) : app.version;
    const active = history.find((v) => v.version === app.version);
    const approved = history
      .filter((v) => v.apiAccess !== "none")
      .sort((a, b) => b.version - a.version)[0];
    const access: AppApiAccess = app.kind === "html" ? (active?.apiAccess ?? "none") : "none";
    const approvedVersion = app.kind === "html" ? (approved?.version ?? null) : null;
    const stale =
      app.kind === "html" &&
      access === "none" &&
      approvedVersion !== null &&
      approvedVersion !== app.version;
    const boundSlots: AppUiSlot[] = [];
    for (const [slot, binding] of this.#surfaces) {
      if (binding.appId === app.appId) boundSlots.push(slot);
    }
    return {
      ...app,
      latestVersion,
      apiGrant: { access, approvedVersion, stale },
      boundSlots,
    };
  }

  onAppDeleted(appId: AppId): void {
    this.#versions.delete(appId);
    this.#kv.delete(appId);
    for (const [slot, binding] of this.#surfaces) {
      if (binding.appId === appId) this.#surfaces.delete(slot);
    }
  }

  listVersions(app: App): AppVersionSummary[] {
    const history = this.#versions.get(app.appId) ?? [];
    return [...history]
      .sort((a, b) => b.version - a.version)
      .map((entry) => ({
        version: entry.version,
        kind: entry.kind,
        ...(entry.fileCount !== null ? { fileCount: entry.fileCount } : {}),
        sizeBytes: entry.sizeBytes,
        approvedAccess: entry.apiAccess,
        active: entry.version === app.version,
        createdAt: entry.createdAt,
      }));
  }

  grantApiAccess(app: App, version: number, access: AppApiGrantAccess, nowIso: string): App {
    if (app.kind !== "html") {
      throw new HostClientRequestError({
        code: "conflict",
        status: 409,
        message: "Opensteer API access can only be granted to static HTML apps.",
      });
    }
    const history = this.#versions.get(app.appId) ?? [];
    const target = history.find((entry) => entry.version === version);
    if (!target || target.kind !== "html") {
      throw new HostClientRequestError({
        code: "not_found",
        status: 404,
        message: `Version ${version} was not found for this app.`,
      });
    }
    target.apiAccess = access;
    return this.decorate({ ...app, updatedAt: nowIso });
  }

  revokeApiAccess(app: App, version: number | undefined, nowIso: string): App {
    const history = this.#versions.get(app.appId) ?? [];
    for (const entry of history) {
      if (version === undefined || entry.version === version) entry.apiAccess = "none";
    }
    return this.decorate({ ...app, updatedAt: nowIso });
  }

  rollback(app: App, version: number, nowIso: string): App {
    const history = this.#versions.get(app.appId) ?? [];
    const target = history.find((entry) => entry.version === version);
    if (!target) {
      throw new HostClientRequestError({
        code: "not_found",
        status: 404,
        message: `Version ${version} was not found for this app.`,
      });
    }
    if (target.kind !== "html") {
      throw new HostClientRequestError({
        code: "conflict",
        status: 409,
        message: "Only static HTML versions support rollback.",
      });
    }
    return this.decorate({
      ...app,
      kind: "html",
      version: target.version,
      server: null,
      state: "running",
      updatedAt: nowIso,
    });
  }

  listSurfaces(): UiSurfaceBinding[] {
    return [...this.#surfaces.values()];
  }

  bindSurface(slot: AppUiSlot, app: App, nowIso: string): UiSurfaceBinding[] {
    if (app.kind !== "html") {
      throw new HostClientRequestError({
        code: "conflict",
        status: 409,
        message: "Only static HTML apps can be applied to a UI surface.",
      });
    }
    this.#surfaces.set(slot, {
      slot,
      appId: app.appId,
      appName: app.name,
      updatedAt: nowIso,
    });
    return this.listSurfaces();
  }

  resetSurface(slot: AppUiSlot): UiSurfaceBinding[] {
    this.#surfaces.delete(slot);
    return this.listSurfaces();
  }

  viewUrl(app: App, theme: AppTheme): string {
    const html = prepareAppHtml(mockHtmlForApp(app, app.version), theme, false, {
      bridgeAvailable: false,
      mockBridge: true,
    });
    return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
  }

  handleBridge(
    app: App,
    kind: "info" | "rpc",
    payload: Record<string, unknown>,
    context: {
      readonly snapshot: Pick<HostSnapshot, "threads" | "tabs" | "waitingRequests">;
      readonly apps: readonly App[];
      /** The owner's standing connected agents, as `connections.list` reads them. */
      readonly connections?: () => readonly AgentConnection[];
      /** One connection's stored operations, newest first. */
      readonly connectionActivity?: (
        connectionId: string,
        before?: string,
      ) => {
        readonly operations: readonly AgentOperationView[];
        readonly nextBefore: string | null;
      };
      readonly nowIso: string;
      readonly renameTask?: (taskId: string, title: string) => void;
    },
  ): unknown {
    const decorated = this.decorate(app);
    const grant = decorated.apiGrant ?? { access: "none", approvedVersion: null, stale: false };
    if (kind === "info") {
      return {
        available: true,
        appId: decorated.appId,
        name: decorated.name,
        version: decorated.version,
        latestVersion: decorated.latestVersion ?? decorated.version,
        access: grant.access,
        approvedVersion: grant.approvedVersion,
        stale: grant.stale,
        theme: "dark",
      };
    }

    const method = String(payload.method ?? "");
    const params = (payload.params ?? {}) as Record<string, unknown>;
    const appKv = this.#kv.get(app.appId) ?? new Map<string, KvRow>();
    this.#kv.set(app.appId, appKv);

    if (method === "kv.get") {
      const key = String(params.key ?? "");
      return { entry: appKv.get(key) ?? null };
    }
    if (method === "kv.list") {
      const prefix = typeof params.prefix === "string" ? params.prefix : "";
      return {
        entries: [...appKv.values()].filter((row) => !prefix || row.key.startsWith(prefix)),
      };
    }
    if (method === "kv.set") {
      const key = String(params.key ?? "");
      const row: KvRow = { key, value: params.value, updatedAt: context.nowIso };
      appKv.set(key, row);
      return { entry: row };
    }
    if (method === "kv.delete") {
      const key = String(params.key ?? "");
      return { deleted: appKv.delete(key) };
    }

    if (grant.access === "none") {
      throw new HostClientRequestError({
        code: "forbidden",
        status: 403,
        reason: grant.stale ? "app-api-approval-stale" : "app-api-not-granted",
        message: grant.stale
          ? "This version of the app has not been approved for Opensteer API access yet."
          : "Opensteer API access is off for this app.",
      });
    }

    if (method === "tasks.list") {
      const includeDone = params.includeDone === true;
      const query = typeof params.query === "string" ? params.query.trim().toLowerCase() : "";
      const folder = typeof params.folder === "string" ? params.folder.trim() : "";
      const limit =
        typeof params.limit === "number" ? Math.min(200, Math.max(1, params.limit)) : 50;
      const tasks = context.snapshot.threads
        .filter(appVisible)
        .filter((t) => includeDone || t.doneAt === null)
        .filter((t) => !query || t.title.toLowerCase().includes(query))
        .filter((t) => !folder || t.folder === folder)
        .slice(0, limit)
        .map((t) => ({
          id: t.id,
          title: t.title,
          status: t.status,
          done: t.doneAt !== null,
          accessMode: t.accessMode,
          folder: t.folder ?? null,
          icon: t.icon ?? null,
          color: t.color ?? "slate",
          pendingRequestCount: t.pendingRequests,
          createdAt: t.createdAt,
          updatedAt: t.updatedAt,
        }));
      return { tasks };
    }
    if (method === "tabs.list") {
      const tabs = [...context.snapshot.tabs.rows.values()].map((tab) => ({
        tabId: tab.tabId,
        kind: tab.kind,
        title: tab.title,
        ...(tab.url ? { url: tab.url } : {}),
        ...(tab.appId ? { appId: tab.appId } : {}),
        groupId: tab.groupId ?? null,
      }));
      return { tabs, groups: [] };
    }
    if (method === "requests.list") {
      // A connected agent's own ask names its connection, never its hidden session task.
      const sessions = new Map(
        context.snapshot.threads.flatMap((thread) =>
          thread.externalWork
            ? [[thread.externalWork.sessionId, thread.externalWork.connection.id] as const]
            : [],
        ),
      );
      return {
        requests: context.snapshot.waitingRequests.map((item) => {
          const sessionId = item.request.originatingAgentSessionId;
          const connectionId = sessionId ? sessions.get(sessionId) : undefined;
          return {
            id: item.request.id,
            threadId: sessionId
              ? null
              : (item.presentation?.threadId ?? item.request.originatingThreadId),
            ...(connectionId ? { connectionId } : {}),
            kind: item.request.kind,
            status: item.request.status,
            title: item.request.kind,
            createdAt: item.request.createdAt,
          };
        }),
      };
    }
    if (method === "connections.list") {
      return {
        connections: (context.connections?.() ?? []).map((connection) => ({
          id: connection.id,
          name: connection.label,
          client: connection.clientName,
          verified:
            connection.identityAtConsent?.kind === "verified" &&
            connection.verificationWithdrawnAt === undefined,
          state: connection.state ?? "active",
          connectedAt: connection.connectedAt ?? connection.createdAt,
          lastOperationAt:
            context.connectionActivity?.(connection.id).operations[0]?.createdAt ?? null,
        })),
      };
    }
    if (method === "connections.activity") {
      const connectionId = String(params.connectionId ?? "");
      if (!(context.connections?.() ?? []).some(({ id }) => id === connectionId))
        throw new HostClientRequestError({
          code: "not_found",
          status: 404,
          message: "Connection not found.",
        });
      const before = typeof params.before === "string" ? params.before : undefined;
      const page = context.connectionActivity?.(connectionId, before) ?? {
        operations: [],
        nextBefore: null,
      };
      return {
        operations: page.operations.map((operation) => ({
          id: operation.id,
          tool: operation.tool,
          effect: operation.effect,
          target: {
            kind: operation.target.grant.kind,
            name: operation.target.name,
            device: operation.target.device?.name ?? null,
          },
          state: operation.state,
          outcome: operation.outcome,
          decidedBy: operation.decision?.by ?? null,
          requestId: operation.requestId,
          at: operation.createdAt,
          endedAt: operation.completedAt,
        })),
        nextBefore: page.nextBefore,
      };
    }
    if (method === "apps.list") {
      return {
        apps: context.apps.map((item) => ({
          appId: item.appId,
          name: item.name,
          kind: item.kind,
          state: item.state,
          version: item.version,
        })),
      };
    }
    if (method === "automations.list") {
      return { automations: [] };
    }

    if (grant.access !== "read-write") {
      throw new HostClientRequestError({
        code: "forbidden",
        status: 403,
        reason: "app-api-read-write-required",
        message: "This action requires Read & work API access for this app.",
      });
    }

    if (method === "tasks.send") {
      const taskId = String(params.taskId ?? "");
      const thread = appTask(context.snapshot.threads, taskId);
      if (thread.accessMode !== "approval-required") {
        throw new HostClientRequestError({
          code: "forbidden",
          status: 403,
          reason: "task-requires-person-send",
          message: "Apps can only send directly to approval-required tasks.",
        });
      }
      return { accepted: true };
    }

    if (
      method === "tasks.update" &&
      typeof params.taskId === "string" &&
      typeof params.title === "string"
    ) {
      appTask(context.snapshot.threads, params.taskId);
      context.renameTask?.(params.taskId, params.title);
      return { task: { id: params.taskId, title: params.title } };
    }

    throw new HostClientRequestError({
      code: "bad_request",
      status: 400,
      message: `Unsupported mock app API method: ${method}`,
    });
  }
}
