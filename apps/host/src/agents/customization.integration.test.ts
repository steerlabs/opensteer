import { parseCaptureJsonl } from "@opensteer/shared/test-support/captureJsonl";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ModelSelectionSchema, ThreadIdSchema, UiThemeIdSchema } from "@opensteer/core";
import { HttpHostClient, type WebSocketClient } from "@opensteer/client/host";
import { HarnessRegistry } from "@opensteer/harness";
import { CodexHarnessDriver } from "@opensteer/harness-codex";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { startVerticalStack, type VerticalStack } from "./vertical-stack.test-support.js";

const databaseUrl = process.env.OPENSTEER_TEST_DATABASE_URL;
// Reason: this end-to-end journey needs the PostgreSQL that `pnpm test:integration` provides.
const integration = databaseUrl ? describe : describe.skip;
const fakeCodexAppServer = fileURLToPath(
  new URL(
    "../../../../packages/harness-codex/src/test-fixtures/fake-codex-app-server.mjs",
    import.meta.url,
  ),
);
const taskModel = ModelSelectionSchema.parse({
  modelId: "gpt-5.6-sol",
  options: { effort: "low" },
  providerId: "openai",
});
const waitOptions = { timeout: 20_000, interval: 50 };

interface CapturedEntry {
  readonly method?: string;
  readonly params?: {
    readonly cwd?: string;
    readonly ephemeral?: boolean;
    readonly additionalContext?: Readonly<Record<string, unknown>>;
    readonly input?: readonly { readonly text?: string }[];
  };
}

integration("End-to-end customization vertical stack (themes, task naming, thread folders)", () => {
  let stack: VerticalStack | undefined;
  let client: HttpHostClient | undefined;
  const scratches: string[] = [];

  afterEach(async () => {
    client?.dispose();
    client = undefined;
    vi.unstubAllEnvs();
    await stack?.close();
    stack = undefined;
    for (const path of scratches.splice(0)) {
      await rm(path, { force: true, recursive: true });
    }
  }, 60_000);

  it("syncs themes live via filesystem watch and ui.theme.set, injects taskTitleInstructions, and runs tasks in optional folders with AGENTS.md", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "opensteer-customize-"));
    scratches.push(scratch);
    const codexHome = join(scratch, "codex-home");
    await mkdir(codexHome, { recursive: true, mode: 0o700 });
    await writeFile(
      join(codexHome, "auth.json"),
      JSON.stringify({ OPENAI_API_KEY: "sk-customize-fixture", auth_mode: "apikey" }),
    );
    vi.stubEnv("CODEX_HOME", codexHome);
    const captureFile = join(scratch, "capture.jsonl");
    const scriptFile = join(scratch, "titles.json");
    await writeFile(
      scriptFile,
      JSON.stringify({ "gpt-6-luna": { reply: "tax receipts\nreceipt" } }),
    );

    stack = await startVerticalStack({
      catalogTimeoutMs: 30_000,
      databaseUrl: databaseUrl!,
      harnessInstance: {
        config: {},
        driverKind: "codex",
        sourceId: "openai",
        stateKind: "ambient",
      },
      harnesses: () => {
        const registry = new HarnessRegistry();
        registry.registerDriver(
          new CodexHarnessDriver({
            launch: {
              arguments: [
                fakeCodexAppServer,
                "--scenario=vertical",
                `--capture=${captureFile}`,
                "--unique-threads",
                "--background-models",
                `--title-script=${scriptFile}`,
              ],
              executable: process.execPath,
            },
          }),
        );
        return registry;
      },
      runTimeoutMs: 60_000,
    });
    const active = stack;

    // Connect a real HttpHostClient over live WebSocket, just like the web/desktop app.
    client = new HttpHostClient({
      baseUrl: active.hostOrigin,
      fetch: (input, init) => {
        const headers = new Headers(init?.headers);
        headers.set("cookie", active.sessionCookie);
        headers.set("origin", active.hostOrigin.origin);
        return fetch(input, { ...init, headers });
      },
      webSocketFactory: (url) =>
        new WebSocket(url, {
          headers: { cookie: active.sessionCookie, origin: active.hostOrigin.origin },
        }) as unknown as WebSocketClient,
    });
    await client.load();
    // Reading uiTheme triggers automatic "settings" resource watching, identical to UiThemeController.
    expect(client.getSnapshot().uiTheme?.active ?? null).toBeNull();

    // 1. Write Agent home AGENTS.md, a subfolder AGENTS.md, a theme file, and settings.json.
    const homePath = await realpath(active.agentHome.path);
    const themesDir = join(homePath, "themes");
    const taxesDir = join(homePath, "taxes-2026");
    await mkdir(themesDir, { recursive: true });
    await mkdir(taxesDir, { recursive: true });
    await writeFile(join(homePath, "AGENTS.md"), "Standing home rule: be concise.\n");
    await writeFile(join(taxesDir, "AGENTS.md"), "Taxes 2026 rule: track receipts in CSV.\n");
    await writeFile(
      join(themesDir, "rose-pink.json"),
      JSON.stringify({
        name: "Rose Pink",
        appearance: "light",
        canvas: "#fff0f6",
        accent: "#e64980",
        css: '[data-slot="sidebar"] { border-color: #f8bbd0; }',
      }),
    );
    await writeFile(
      join(homePath, "settings.json.tmp"),
      JSON.stringify({
        theme: "rose-pink",
        taskTitleInstructions: "Keep titles under 4 words in lowercase.",
      }),
    );
    await rename(join(homePath, "settings.json.tmp"), join(homePath, "settings.json"));

    // Live sync: HttpHostClient receives the new theme automatically without reloading.
    // Raw CSS starts unapproved until the person explicitly enables it for this revision.
    await vi.waitFor(() => {
      const uiTheme = client!.getSnapshot().uiTheme;
      expect(uiTheme?.active).toMatchObject({
        id: "rose-pink",
        name: "Rose Pink",
        appearance: "light",
        canvas: "#fff0f6",
        accent: "#e64980",
        css: '[data-slot="sidebar"] { border-color: #f8bbd0; }',
      });
      expect(uiTheme?.approvedCssRevision).toBeUndefined();
      expect(uiTheme?.available).toEqual([
        { id: "rose-pink", name: "Rose Pink", appearance: "light", hasCss: true },
      ]);
    }, waitOptions);

    // Person enables custom CSS for this exact revision via Settings RPC.
    const rev1 = client.getSnapshot().uiTheme!.active!.revision;
    await client.setUiTheme!(UiThemeIdSchema.parse("rose-pink"), { approveCssRevision: rev1 });
    await vi.waitFor(() => {
      expect(client!.getSnapshot().uiTheme?.approvedCssRevision).toBe(rev1);
    }, waitOptions);

    // Reject approving a mismatched/stale revision.
    await expect(
      client.setUiTheme!(UiThemeIdSchema.parse("rose-pink"), { approveCssRevision: "stale-rev" }),
    ).rejects.toThrow(/changed on disk/iu);

    // Live edit to themes/rose-pink.json propagates automatically and advances revision so old CSS approval no longer matches.
    await writeFile(
      join(themesDir, "rose-pink.json.tmp"),
      JSON.stringify({
        name: "Deep Rose",
        appearance: "light",
        canvas: "#ffe4f0",
        accent: "#d6336c",
        css: '[data-slot="sidebar"] { border-color: #d6336c; }',
      }),
    );
    await rename(join(themesDir, "rose-pink.json.tmp"), join(themesDir, "rose-pink.json"));
    await vi.waitFor(() => {
      const activeTheme = client!.getSnapshot().uiTheme?.active;
      expect(activeTheme).toMatchObject({
        id: "rose-pink",
        name: "Deep Rose",
        canvas: "#ffe4f0",
        accent: "#d6336c",
      });
      expect(activeTheme?.revision).not.toBe(rev1);
    }, waitOptions);

    // 2. Settings "Reset to default" (ui.theme.set -> null) preserves taskTitleInstructions, clears theme and clears CSS approval.
    await client.setUiTheme!(null);
    await vi.waitFor(() => {
      expect(client!.getSnapshot().uiTheme?.active).toBeNull();
      expect(client!.getSnapshot().uiTheme?.approvedCssRevision).toBeUndefined();
    }, waitOptions);
    expect(JSON.parse(await readFile(join(homePath, "settings.json"), "utf8"))).toEqual({
      taskTitleInstructions: "Keep titles under 4 words in lowercase.",
    });

    // Re-enabling the theme via Settings RPC (ui.theme.set -> "rose-pink") activates it live again.
    await client.setUiTheme!(UiThemeIdSchema.parse("rose-pink"));
    await vi.waitFor(() => {
      expect(client!.getSnapshot().uiTheme?.active?.id).toBe("rose-pink");
    }, waitOptions);

    // 3. Create a task in folder "taxes-2026" and send a message; verify cwd, combined AGENTS.md, and naming instructions.
    const folderThread = await client.createThread({
      accessMode: "full-access",
      environmentId: active.environmentId,
      folder: "taxes-2026",
      generateTitle: true,
      harnessInstanceId: active.harnessInstanceId,
      idempotencyKey: `folder-${randomUUID()}`,
      modelSelection: taskModel,
      title: "Sort 2026 receipts",
    });
    expect(folderThread.folder).toBe("taxes-2026");

    const folderTurn = await active.sendMessage({
      text: "Sort 2026 receipts",
      threadId: ThreadIdSchema.parse(folderThread.id),
    });
    expect(folderTurn.status).toBe("completed");

    // Create a default task (no folder) and verify cwd stays at Agent home.
    const defaultThread = await client.createThread({
      accessMode: "full-access",
      environmentId: active.environmentId,
      harnessInstanceId: active.harnessInstanceId,
      idempotencyKey: `default-${randomUUID()}`,
      modelSelection: taskModel,
      title: "General task",
    });
    expect(defaultThread.folder ?? null).toBeNull();

    const defaultTurn = await active.sendMessage({
      text: "Hello from default home",
      threadId: ThreadIdSchema.parse(defaultThread.id),
    });
    expect(defaultTurn.status).toBe("completed");

    // Wait for background task naming to fire on the folder task and inspect captured Codex requests.
    await vi.waitFor(async () => {
      const entries = parseCaptureJsonl<CapturedEntry>(
        await readFile(captureFile, "utf8").catch(() => ""),
      );
      const threadStarts = entries.filter(
        (entry) => entry.method === "thread/start" && entry.params?.ephemeral !== true,
      );
      expect(threadStarts.length).toBeGreaterThanOrEqual(2);

      // Folder task started inside <Agent home>/taxes-2026; default task stayed at <Agent home>.
      expect(threadStarts.some((entry) => entry.params?.cwd === taxesDir)).toBe(true);
      expect(threadStarts.some((entry) => entry.params?.cwd === homePath)).toBe(true);

      const turnStarts = entries.filter((entry) => entry.method === "turn/start");
      const taxesTurn = turnStarts.find((entry) => entry.params?.cwd === taxesDir);
      const defaultTurnEntry = turnStarts.find(
        (entry) =>
          entry.params?.cwd === homePath &&
          entry.params?.input?.some((part) => part.text?.includes("Hello from default home")),
      );
      expect(taxesTurn).toBeDefined();
      expect(defaultTurnEntry).toBeDefined();

      // Folder task received BOTH Agent home AGENTS.md and taxes-2026/AGENTS.md.
      const taxesInstructions = JSON.stringify(taxesTurn?.params?.additionalContext ?? {});
      expect(taxesInstructions).toContain("Standing home rule: be concise.");
      expect(taxesInstructions).toContain("Taxes 2026 rule: track receipts in CSV.");

      // Default task received Agent home AGENTS.md without taxes-2026's rules.
      const defaultInstructions = JSON.stringify(defaultTurnEntry?.params?.additionalContext ?? {});
      expect(defaultInstructions).toContain("Standing home rule: be concise.");
      expect(defaultInstructions).not.toContain("Taxes 2026 rule");

      // Background task naming received the person's taskTitleInstructions from settings.json.
      const namingTurn = turnStarts.find((entry) =>
        entry.params?.input?.some((part) =>
          part.text?.includes("Keep titles under 4 words in lowercase."),
        ),
      );
      expect(namingTurn).toBeDefined();
    }, waitOptions);
  }, 120_000);
});
