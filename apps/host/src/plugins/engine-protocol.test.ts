import { expect, test, vi } from "vitest";
import {
  HostMessageSchema,
  EngineMessageSchema,
  operations,
  checkPluginOutputSize,
  parseIpcMessage,
} from "./engine-protocol.js";
import { catalogPage } from "./catalog-page.js";
import { PluginExecutions } from "./plugin-executions.js";
import { PluginService } from "./plugin-service.js";
import { withTimeout } from "@opensteer/shared/withTimeout";

test("parses every envelope at the IPC boundary and refuses malformed requests", () => {
  expect(
    EngineMessageSchema.safeParse({ type: "diagnostic", phase: "x".repeat(2 * 1024 * 1024) })
      .success,
  ).toBe(false);
  expect(
    HostMessageSchema.safeParse({
      type: "callbackResult",
      id: "large",
      result: "x".repeat(2 * 1024 * 1024),
    }).success,
  ).toBe(false);
  expect(
    EngineMessageSchema.safeParse({
      type: "execution",
      execution: {
        id: "large",
        caller: "task",
        state: "completed",
        interaction: null,
        result: { status: "completed", logs: ["字".repeat(30000)] },
      },
    }).success,
  ).toBe(false);
  expect(
    HostMessageSchema.safeParse({
      type: "request",
      id: "one",
      operation: "execute",
      context: { caller: "owner:task", mode: "ask" },
      input: { code: "return 1;" },
    }).success,
  ).toBe(true);
  for (const value of [
    { type: "cancel" },
    {
      type: "request",
      id: "one",
      operation: "execute",
      context: { caller: "owner", mode: "ask" },
      input: { code: 3 },
    },
    { type: "request", id: "one", operation: "unknown", input: {} },
  ])
    expect(HostMessageSchema.safeParse(value).success).toBe(false);
  expect(
    EngineMessageSchema.safeParse({
      type: "error",
      id: "one",
      error: { code: "interrupted", message: "Engine exited" },
    }).success,
  ).toBe(true);
  expect(
    EngineMessageSchema.safeParse({
      type: "execution",
      execution: { id: "one", caller: "owner", state: "waiting", interaction: null },
    }).success,
  ).toBe(true);
  expect(
    EngineMessageSchema.safeParse({
      type: "error",
      id: "one",
      error: { code: "anything", message: "bad" },
    }).success,
  ).toBe(false);
  expect(
    operations.install.output.safeParse({ status: "build-error", error: { reason: "Syntax" } })
      .success,
  ).toBe(true);
});
test("account credential operations name one slot and answer a credential bound as the engine binds it", () => {
  const slot = { plugin: "app_test", requirement: "service", scope: "user" };
  expect(
    HostMessageSchema.safeParse({
      type: "request",
      id: "credential",
      operation: "accountCredential",
      context: { caller: "personal", mode: "automatic" },
      input: { ...slot, purpose: "call" },
    }).success,
  ).toBe(true);
  for (const input of [
    { ...slot, account: "acct_test", purpose: "hook" },
    { ...slot, purpose: "check" },
  ])
    expect(operations.accountCredential.input.safeParse(input).success).toBe(true);
  for (const input of [
    slot,
    { ...slot, purpose: "read" },
    { ...slot, scope: "team", purpose: "call" },
    { ...slot, account: "", purpose: "call" },
    { ...slot, purpose: "call", owner: "someone" },
  ])
    expect(operations.accountCredential.input.safeParse(input).success).toBe(false);
  const credential = {
    account: {
      id: "acct_test",
      method: "oauth",
      generation: 2,
      fields: { access_token: "token", picked_file_ids: ["one"] },
      provider: {
        name: "Service",
        hosts: ["api.example.com"],
        auth: { oauth: { type: "oauth2", scopes: ["read"], plain: ["picked_file_ids"] } },
      },
      managed: true,
      drivePickerSelection: true,
    },
    label: "Work",
    expiresAt: 1_700_000_000_000,
    scopes: ["read"],
  };
  expect(operations.accountCredential.output.parse(credential)).toEqual(credential);
  const secrets = {
    ...credential,
    account: { ...credential.account, managed: undefined, drivePickerSelection: undefined },
    expiresAt: null,
    scopes: null,
  };
  expect(operations.accountCredential.output.safeParse(secrets).success).toBe(true);
  for (const output of [
    { ...credential, extra: true },
    { ...credential, expiresAt: "soon" },
    { ...credential, account: { ...credential.account, managed: false } },
    { ...credential, account: { ...credential.account, provider: { hosts: [] } } },
    { label: "Work", expiresAt: null, scopes: null },
  ])
    expect(operations.accountCredential.output.safeParse(output).success).toBe(false);

  expect(operations.accountList.input.safeParse(slot).success).toBe(true);
  expect(operations.accountList.input.safeParse({ ...slot, account: "acct_test" }).success).toBe(
    false,
  );
  expect(
    operations.accountList.output.safeParse({
      accounts: [{ account: "acct_test", label: "Work" }],
    }).success,
  ).toBe(true);
  expect(
    operations.accountRejected.input.safeParse({ ...slot, account: "acct_test", token: "t" })
      .success,
  ).toBe(true);
  for (const input of [
    { ...slot, token: "t" },
    { ...slot, account: "acct_test", token: "" },
    { ...slot, account: "acct_test", generation: 1 },
  ])
    expect(operations.accountRejected.input.safeParse(input).success).toBe(false);
  expect(operations.accountRejected.output.safeParse({ renewed: true }).success).toBe(true);
  expect(operations.accountRejected.output.safeParse({}).success).toBe(false);
});
test("source and HTTP payloads keep their own limits instead of the agent result limit", () => {
  expect(() =>
    parseIpcMessage(HostMessageSchema, {
      type: "callbackResult",
      id: "large",
      result: "x".repeat(2 * 1024 * 1024),
    }),
  ).toThrow(/Earlier calls may have taken effect/u);
  const files = [{ path: "index.ts", content: "x".repeat(3 * 1024 * 1024) }];
  expect(
    HostMessageSchema.safeParse({
      type: "request",
      id: "source",
      operation: "install",
      context: { caller: "personal", mode: "automatic" },
      input: {
        kind: "files",
        files,
        publication: {
          commit: { pluginId: "app_test" },
          publisher: { subject: { kind: "person" }, homeSource: false },
        },
      },
    }).success,
  ).toBe(true);
  expect(
    EngineMessageSchema.safeParse({
      type: "result",
      id: "source",
      operation: "export",
      result: files,
    }).success,
  ).toBe(true);
  expect(() => checkPluginOutputSize("export", files)).not.toThrow();
  expect(() => checkPluginOutputSize("describe", files)).toThrow(/result too large/iu);
  expect(
    HostMessageSchema.safeParse({
      type: "request",
      id: "page",
      operation: "page",
      context: { caller: "personal", mode: "automatic" },
      input: {
        plugin: "app_test",
        request: {
          url: "https://example.com",
          method: "POST",
          headers: {},
          body: Buffer.alloc(1024 * 1024).toString("base64"),
        },
      },
    }).success,
  ).toBe(true);
});

test.each(["cancelled", "expired", "interrupted", "failed"] as const)(
  "does not return a pending form as a %s execution result",
  (state) => {
    const executions = new PluginExecutions(
      {} as ConstructorParameters<typeof PluginExecutions>[0],
    );
    const row = {
      id: "ended",
      state,
      requestId: null,
      result: {
        status: "input-required",
        elicitation: { requestedSchema: { enum: ["private choice"] } },
      },
    } as unknown as import("@opensteer/database").PluginExecutionRecord;
    expect(executions.result(row)).not.toHaveProperty("result");
  },
);

test("catalog cursors retain order and search and refuse changed listings and foreign cursors", () => {
  const entries = ["alpha", "beta", "gamma"].map((id) => ({ id, name: id, package: id }));
  const first = catalogPage(entries, { limit: 1 });
  expect(first.items[0]?.id).toBe("alpha");
  const second = catalogPage(entries, { cursor: first.cursor!, limit: 2 });
  expect(second.items.map((item) => item.id)).toEqual(["beta", "gamma"]);
  expect(second.cursor).toBeNull();
  expect(catalogPage(entries, { search: " BETA " }).items.map((item) => item.id)).toEqual(["beta"]);
  expect(() => catalogPage(entries, { search: "beta", cursor: first.cursor! })).toThrow(/cursor/u);
  expect(() => catalogPage(entries.slice(1), { cursor: first.cursor! })).toThrow(/cursor/u);
  expect(() => catalogPage(entries, { cursor: "garbage" })).toThrow(/cursor/u);
});

test("stops restarting after consecutive losses even when failed starts are far apart", async () => {
  let now = 0;
  const time = vi.spyOn(Date, "now").mockImplementation(() => now);
  let unavailable!: () => void;
  const stopped = new Promise<void>((resolve) => {
    unavailable = resolve;
  });
  const service = new PluginService({
    databaseUrl: "postgres://unused",
    dataDirectory: "/tmp/unused-plugin-test",
    owner: "owner",
    credentialKey: new Uint8Array(32),
    origin: "https://fixture.invalid",
    processEntry: new URL("./absent-plugin-engine.mjs", import.meta.url),
    onState: (state) => {
      if (state.status === "starting") now += 31_000;
      if (state.status === "unavailable") unavailable();
    },
  });
  try {
    await expect(service.start()).rejects.toMatchObject({ code: "interrupted" });
    await withTimeout(stopped, 5_000, {
      timeoutError: () => new Error("Repeated engine loss did not make the subsystem unavailable"),
    });
    expect(service.state()).toMatchObject({ status: "unavailable", generation: 3 });
  } finally {
    await service.close();
    time.mockRestore();
  }
});
