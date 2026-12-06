import { type App, type AppId, type AppVersionSummary } from "@opensteer/core";
import { prepareAppHtml, type AppTheme } from "@opensteer/shared/appFrame";
import { HostClientRequestError } from "../host/client.js";

export const mockLinkedInRoomAppId = "app_10000000-0000-4000-8000-000000000005" as AppId;

interface StoredVersion {
  readonly version: number;
  readonly kind: "html" | "server";
  readonly fileCount: number | null;
  readonly sizeBytes: number | null;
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

export class MockProgrammableApps {
  readonly #versions = new Map<AppId, StoredVersion[]>();
  readonly #kv = new Map<AppId, Map<string, KvRow>>();

  seed(apps: readonly App[], nowIso: string): App[] {
    this.#versions.clear();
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
    return {
      ...app,
      latestVersion,
    };
  }

  onAppDeleted(appId: AppId): void {
    this.#versions.delete(appId);
    this.#kv.delete(appId);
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
        active: entry.version === app.version,
        createdAt: entry.createdAt,
      }));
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
      readonly nowIso: string;
    },
  ): unknown {
    const decorated = this.decorate(app);
    if (kind === "info") {
      return {
        available: true,
        appId: decorated.appId,
        name: decorated.name,
        version: decorated.version,
        latestVersion: decorated.latestVersion ?? decorated.version,
        connectionAvailable: false,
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

    if (method === "tools.list") return { tools: [] };
    throw new HostClientRequestError({
      code: "not_found",
      status: 404,
      message: "That item is unavailable.",
    });
  }
}
