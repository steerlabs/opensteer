import { afterEach, expect, it, vi } from "vitest";
// @ts-expect-error Standalone JavaScript executable.
import { createBrowserHarness } from "./cdp.mjs";

interface ActivityRecord {
  readonly kind: "click" | "scroll" | "typing" | "navigation" | "dialog";
  readonly at: string;
  readonly sinceLastAgentCommand: boolean;
}

class HarnessClient {
  listeners = new Set<(event: Record<string, unknown>) => void>();
  closers = new Set<(error: Error) => void>();
  activity: ActivityRecord | null = null;
  attachActivity: ActivityRecord | null = null;
  resumeActivity: ActivityRecord | null = null;

  async command(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    if (method === "Opensteer.resumeTab")
      return {
        surfaceId: params.surfaceId,
        targetId: "target",
        documentId: "document",
        reloaded: false,
        dialog: null,
        userActivity: this.resumeActivity,
        pageResize: null,
      };
    if (method === "Target.attachToTarget") {
      // Attaching alone does not count as an agent page command; activity stays unseen until one runs.
      const observed = this.attachActivity ?? this.resumeActivity;
      if (observed) this.activity = observed;
      return {
        sessionId: "cdp-target",
        dialog: null,
        ...(observed ? { userActivity: observed } : {}),
      };
    }
    if (method === "Target.getTargetInfo")
      return {
        targetInfo: {
          targetId: "target",
          title: "Order form",
          url: "https://example.test/form",
          ...(this.activity ? { userActivity: this.activity } : {}),
        },
      };
    if (method === "Runtime.evaluate") {
      if (this.activity) this.activity = { ...this.activity, sinceLastAgentCommand: false };
      return {
        result: {
          value: {
            url: "https://example.test/form",
            title: "Order form",
            w: 800,
            h: 600,
            sx: 0,
            sy: 0,
            pw: 800,
            ph: 1200,
          },
        },
      };
    }
    return {};
  }

  onEvent(listener: (event: Record<string, unknown>) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onClose(listener: (error: Error) => void) {
    this.closers.add(listener);
    return () => this.closers.delete(listener);
  }

  drainEvents() {
    return [];
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

it("reports person typing that happened after attach on the first pageInfo() call", async () => {
  const stderr: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr.push(String(chunk));
    return true;
  });
  const client = new HarnessClient();
  const harness = createBrowserHarness(client, "tab-form");
  await harness.attach();

  const typedAt = new Date().toISOString();
  client.activity = { kind: "typing", at: typedAt, sinceLastAgentCommand: true };

  const info = await harness.pageInfo();
  expect(info.userActivity).toEqual({
    kind: "typing",
    at: typedAt,
    sinceLastAgentCommand: true,
  });
  expect(stderr.join("")).toMatch(/\[opensteer\] The person typed in this page/u);

  const next = await harness.pageInfo();
  expect(next.userActivity).toEqual({
    kind: "typing",
    at: typedAt,
    sinceLastAgentCommand: false,
  });
});

it("reports person activity observed on Target.attachToTarget after resumeTab", async () => {
  const stderr: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr.push(String(chunk));
    return true;
  });
  const client = new HarnessClient();
  const clickedAt = new Date().toISOString();
  client.resumeActivity = null;
  client.attachActivity = { kind: "click", at: clickedAt, sinceLastAgentCommand: true };

  const harness = createBrowserHarness(client, "tab-form");
  await harness.attach();

  const tab = await harness.currentTab();
  expect(tab.userActivity).toEqual({
    kind: "click",
    at: clickedAt,
    sinceLastAgentCommand: true,
  });
  expect(stderr.join("")).toMatch(/\[opensteer\] The person clicked in this page/u);
  expect(stderr).toHaveLength(1);
});

it("keeps pre-attach activity unseen until a page command runs and prints stderr once", async () => {
  const stderr: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr.push(String(chunk));
    return true;
  });
  const client = new HarnessClient();
  const typedAt = new Date().toISOString();
  client.resumeActivity = { kind: "typing", at: typedAt, sinceLastAgentCommand: true };

  const harness = createBrowserHarness(client, "tab-form");
  await harness.attach();

  const first = await harness.pageInfo();
  const second = await harness.pageInfo();
  expect(first.userActivity).toEqual({
    kind: "typing",
    at: typedAt,
    sinceLastAgentCommand: true,
  });
  expect(second.userActivity).toEqual({
    kind: "typing",
    at: typedAt,
    sinceLastAgentCommand: false,
  });
  expect(stderr).toHaveLength(1);
});
