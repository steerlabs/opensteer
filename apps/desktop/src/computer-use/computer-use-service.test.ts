import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { RunnerIdSchema, createId, type HostInstanceId } from "@opensteer/core";
import { nodeErrorCode } from "@opensteer/shared/nodeError";
import { DeploymentConnectionSchema } from "@opensteer/client/connections";
import { testDiscoveryEnvelope } from "@opensteer/client/test-support";
import { deviceDefinitions } from "@opensteer/integration-catalog/devices";
import { parseComputerAppConfig } from "@opensteer/integration-core/computer-app";
import { computerAppOperationContract } from "@opensteer/integration-core/computer-app-tools";
import {
  ComputerUseSessionIdSchema,
  IntegrationsModuleEventSchema,
  RunnerAuxiliaryRequestIdSchema,
  RunnerAuxiliaryStreamIdSchema,
  RunnerBootIdSchema,
  RunnerConnectionIdSchema,
  RunnerConnectionLeaseIdSchema,
  computerUseDataApps,
  computerUseHelperProtocolVersion,
  type ComputerUseDataAppId,
  type ComputerUseDataGrants,
  type ComputerUsePermissions,
  type ComputerUseResolvedApp,
  type IntegrationsModuleEvent,
} from "@opensteer/protocol";
import { desktopComputerUseUnsupported } from "@opensteer/protocol/desktop";

import type { RunnerModuleStream } from "@opensteer/runner-client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
// The Runner's own integrations module and bridge client, so a Host frame
// reaches desktop main exactly as it does in the Runner process.
import { ComputerUseHandler } from "../../../runner/src/computer-apps/computer-use-handler.js";
import { createMacosAppProvider } from "../../../runner/src/computer-apps/macos-app-provider.js";
import { createHelperAppProvider } from "../../../runner/src/computer-apps/helper-app-provider.js";
import { ComputerAppModuleHandler } from "../../../runner/src/computer-apps/module-handler.js";

import { EventEmitter } from "node:events";
import type { App, PowerMonitor } from "electron";
import { DesktopShutdown } from "../app/desktop-shutdown.js";
import { AppleDataHelper } from "../apple-data/apple-data-helper.js";
import { fakeAppleDataHelper } from "../apple-data/apple-data-helper.test-support.js";
import { ComputerUseService, computerUseShutdownStep } from "./computer-use-service.js";
import { computerUseFrameReader, encodeComputerUseFrame } from "./helper-frames.js";
import type { ComputerUseHelperProcess } from "./helper-install.js";
import type { LockedUseProcess } from "./locked-use.js";
import {
  computerUseHelperAppName,
  computerUseHelperAppPath,
  computerUseHelperExecutablePath,
  computerUseHelperRoot,
  computerUseHelperSocketPath,
} from "./helper-paths.js";

const runnerId = "rnr_5d6e7f80-9a1b-4c2d-8e3f-4a5b6c7d8e9f";
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

// The service installs and starts its helper under the macOS-only lifecycle
// lock (`O_EXLOCK`), which no other platform has; macOS CI runs these suites.
const onMac = process.platform === "darwin";

describe("where computer use is off", () => {
  it.each([
    { name: "on a Mac", platform: "darwin", supported: true },
    // A Linux computer needs a graphical session's runtime directory to reach its driver.
    { name: "on Linux without a graphical session", platform: "linux", env: {}, supported: false },
    // A Windows computer reaches its protocol-12 driver on its per-user pipe.
    { name: "on Windows", platform: "win32", supported: true },
    {
      name: "in a trial on a Mac",
      platform: "darwin",
      off: "Off in this trial.",
      supported: false,
    },
  ] as const)("is supported only $name without a reason to be off", async (input) => {
    const run = vi.fn<ComputerUseHelperProcess>(async () => "");
    const computerUse = new ComputerUseService({
      appBundleId: "com.opensteer.desktop",
      appVersion: "0.0.0",
      bundledHelperPath: () => "/nowhere",
      platform: input.platform,
      run,
      teamId: null,
      ...("env" in input ? { env: input.env } : {}),
      ...("off" in input ? { unsupported: input.off } : {}),
    });
    expect(computerUse.supported).toBe(input.supported);
    if (input.supported) return;
    const detail = "off" in input ? input.off : desktopComputerUseUnsupported;
    await expect(computerUse.lockedUseStatus()).resolves.toEqual({ state: "unavailable", detail });
    await expect(computerUse.setLockedUse(true)).resolves.toEqual({
      state: "unavailable",
      detail,
    });
    await expect(computerUse.startForSlot("dep_1")).resolves.toBeNull();
    expect(run).not.toHaveBeenCalled();
  });
});

// Failure: returning from System Settings leaves Messages reading denied after the helper connection idles out.
// Failure: returning from System Settings leaves computer-use permissions stale after the helper connection idles out.
// Failure: a routine probe wakes an idle or quit helper despite having its last reported permissions or data grants.
// Failure: announcing a grant change installs or launches a helper on a Mac where none is installed.
// Failure: announcing after a data-grant request loses its returned grants or prevents the connected Runner from reading them.

describe.skipIf(!onMac)("approvals on the Mac's own Runner stream", () => {
  const waitLong = { interval: 10, timeout: 10_000 };

  it("reports the person's Stop to the Host even when the helper was unreachable as the Runner connected", async () => {
    // The Runner connects while this Mac has no helper it can read, so its
    // readiness says computer use is not set up — without installing one —
    // and its bridge connection is up before any helper is.
    const harness = await stackHarness({ helperInstallFails: true });
    await vi.waitFor(
      () =>
        expect(
          harness.hostStream.filter(({ type }) => type === "runner.integrations.status"),
        ).toEqual([
          expect.objectContaining({
            apps: [
              expect.objectContaining({
                operations: expect.arrayContaining([
                  expect.objectContaining({ state: "permission-required" }),
                ]),
              }),
            ],
          }),
        ]),
      waitLong,
    );
    expect(harness.helper.methods).toEqual([]);
    harness.helper.state.installFails = false;
    const sessionId = ComputerUseSessionIdSchema.parse(`cus_${globalThis.crypto.randomUUID()}`);

    await harness.observe("observe-1", sessionId);
    await vi.waitFor(
      () => expect(resultOf(harness.hostStream, "observe-1")?.result).toMatchObject({ kind: "ok" }),
      waitLong,
    );
    harness.helper.emit({ event: "session.stopped", params: { reason: "user", sessionId } });

    await vi.waitFor(() =>
      expect(
        harness.hostStream.filter(({ type }) => type === "runner.integrations.computer-use-event"),
      ).toEqual([
        expect.objectContaining({
          event: { event: "session.stopped", params: { reason: "user", sessionId } },
        }),
      ]),
    );
  });
});

describe.skipIf(!onMac)("an app the helper serves, from the Host to the Mac and back", () => {
  const waitLong = { interval: 10, timeout: 10_000 };

  it("reads Contacts through the helper, carrying the Host's access and contract to it", async () => {
    const harness = await dataHarness();
    await vi.waitFor(
      () =>
        expect(contactsStatus(harness.hostStream)).toEqual([
          { detail: "Ready to read", operation: "search_contacts", remedy: null, state: "ready" },
        ]),
      waitLong,
    );
    harness.helper.state.answer = () => ({
      result: {
        value: {
          contacts: [
            {
              birthday: null,
              emails: [],
              id: "c-ada",
              name: "Ada Lovelace",
              organization: null,
              phones: [],
            },
          ],
          nextCursor: null,
        },
      },
    });

    await harness.invoke("contacts-1", { query: "Ada" });

    await vi.waitFor(
      () =>
        expect(invokeResultOf(harness.hostStream, "contacts-1")?.result).toEqual({
          kind: "ok",
          value: {
            contacts: [
              {
                birthday: null,
                emails: [],
                id: "c-ada",
                name: "Ada Lovelace",
                organization: null,
                phones: [],
              },
            ],
            nextCursor: null,
          },
        }),
      waitLong,
    );
    // What reached the process holding the grant is what the Host resolved,
    // not what any hop before it assumed.
    expect(harness.helper.params("data.invoke")).toEqual([
      {
        access: "read",
        arguments: { query: "Ada" },
        contract: searchContactsContract,
        definitionId: "apple-contacts",
        effect: "read",
        operation: "search_contacts",
      },
    ]);
  });

  it("reports a Mac where Contacts was never set up as a grant to allow, installing nothing", async () => {
    const harness = await dataHarness({ installed: false, running: false });
    await vi.waitFor(
      () =>
        expect(contactsStatus(harness.hostStream)).toEqual([
          {
            detail: "Reading Contacts needs macOS access to Contacts for Opensteer Apple Data.",
            operation: "search_contacts",
            remedy: "contacts",
            state: "permission-required",
          },
        ]),
      waitLong,
    );
    expect(harness.helper.commands).not.toContain("/usr/bin/ditto");
    expect(harness.helper.commands).not.toContain("/usr/bin/open");
    expect(harness.helper.frames).toEqual([]);
  });

  it("answers the helper's permission refusal in the grant's words, and looks again", async () => {
    const harness = await dataHarness();
    await vi.waitFor(() => expect(contactsStatus(harness.hostStream)).not.toBeNull(), waitLong);
    // The person turned Contacts off in System Settings since the last look.
    harness.helper.state.grants = { ...harness.helper.state.grants, contacts: "denied" };
    harness.helper.state.answer = () => ({
      error: { code: "permission-required", message: "Reading Contacts needs macOS access." },
    });

    await harness.invoke("contacts-denied", {});

    await vi.waitFor(
      () =>
        expect(invokeResultOf(harness.hostStream, "contacts-denied")?.result).toEqual({
          code: "permission-required",
          kind: "error",
          message: "Reading Contacts needs macOS access to Contacts for Opensteer Apple Data.",
        }),
      waitLong,
    );
    await vi.waitFor(
      () =>
        expect(contactsStatus(harness.hostStream)?.[0]).toMatchObject({
          remedy: "contacts",
          state: "permission-required",
        }),
      waitLong,
    );
  });

  /*
   * How a change to Calendar or Reminders can go wrong between the Host and
   * the process holding the grant, written before the helper served them:
   * - full access not yet allowed reads as the grant to allow, per operation;
   * - a read-only connection's change never reaches the helper;
   * - a change reaches the helper with the Host's access, contract and effect;
   * - a change whose answer is lost — the helper quits, or never answers by
   *   the deadline — may have happened, so it is never repeated or reported
   *   as not done;
   * - a read whose answer is lost changed nothing, so it is a plain failure.
   */
  it("reads Calendar and Reminders as needing full access until it is allowed", async () => {
    const harness = await dataHarness();
    await vi.waitFor(
      () => expect(appStatus(harness.hostStream, "apple-calendar")).not.toBeNull(),
      waitLong,
    );
    for (const [definitionId, remedy, detail] of [
      [
        "apple-calendar",
        "calendars",
        "Calendar needs macOS full access to calendars for Opensteer Apple Data.",
      ],
      [
        "apple-reminders",
        "reminders",
        "Reminders needs macOS full access to reminders for Opensteer Apple Data.",
      ],
    ] as const) {
      const operations = appStatus(harness.hostStream, definitionId);
      expect(operations?.length).toBe(5);
      for (const operation of operations ?? []) {
        expect(operation).toMatchObject({ detail, remedy, state: "permission-required" });
      }
    }
  });

  it("reads Messages as needing the helper's Full Disk Access, and a send as ready while Automation cannot be read", async () => {
    const harness = await dataHarness();
    await vi.waitFor(
      () => expect(appStatus(harness.hostStream, "apple-messages")).not.toBeNull(),
      waitLong,
    );
    expect(appStatus(harness.hostStream, "apple-messages")).toEqual([
      {
        detail: "Reading Messages needs macOS Full Disk Access for Opensteer Apple Data.",
        operation: "query_messages",
        remedy: "full-disk-access",
        state: "permission-required",
      },
      {
        detail: "Reading Messages needs macOS Full Disk Access for Opensteer Apple Data.",
        operation: "export_attachment",
        remedy: "full-disk-access",
        state: "permission-required",
      },
      // Messages is not running, so macOS will not say; the helper checks
      // before it sends, without asking.
      { detail: "Ready", operation: "send_message", remedy: null, state: "ready" },
    ]);
  });

  it("reads Messages again after returning from System Settings with an idle helper connection", async () => {
    const harness = await dataHarness({ idleDisconnectMs: 50 });
    await vi.waitFor(
      () =>
        expect(
          appStatus(harness.hostStream, "apple-messages")?.find(
            ({ operation }) => operation === "export_attachment",
          ),
        ).toMatchObject({ remedy: "full-disk-access", state: "permission-required" }),
      waitLong,
    );
    await vi.waitFor(() => expect(harness.helper.connections()).toBe(0), { timeout: 2_000 });
    const connections = harness.helper.accepted();
    harness.helper.state.grants = {
      ...harness.helper.state.grants,
      "full-disk-access": "granted",
      contacts: "requestable",
    };

    harness.computerUse.announceGrantsChanged();

    await vi.waitFor(
      () =>
        expect(
          appStatus(harness.hostStream, "apple-messages")?.find(
            ({ operation }) => operation === "export_attachment",
          ),
        ).toMatchObject({ remedy: "contacts", state: "permission-required" }),
      { interval: 10, timeout: 2_000 },
    );
    harness.helper.state.grants = { ...harness.helper.state.grants, contacts: "granted" };
    harness.computerUse.announceGrantsChanged();

    await vi.waitFor(
      () =>
        expect(
          appStatus(harness.hostStream, "apple-messages")?.find(
            ({ operation }) => operation === "export_attachment",
          ),
        ).toMatchObject({ remedy: null, state: "ready" }),
      { interval: 10, timeout: 2_000 },
    );
    expect(harness.helper.accepted()).toBe(connections + 1);
    expect(harness.helper.commands).not.toContain("/usr/bin/open");
  });

  it("carries a change to the helper with the Host's read-write access, contract and effect", async () => {
    const harness = await dataHarness();
    harness.helper.state.grants = allGranted;
    const created = { event: { id: "E1@1790000000" } };
    harness.helper.state.answer = () => ({ result: { value: created } });
    const args = { end: "2026-10-01T10:00", start: "2026-10-01T09:00", title: "Review" };

    await harness.invokeApp("calendar-create", {
      access: "read-write",
      arguments: args,
      definitionId: "apple-calendar",
      operation: "create_event",
    });

    await vi.waitFor(
      () =>
        expect(invokeResultOf(harness.hostStream, "calendar-create")?.result).toEqual({
          kind: "ok",
          value: created,
        }),
      waitLong,
    );
    expect(harness.helper.params("data.invoke")).toEqual([
      {
        access: "read-write",
        arguments: args,
        contract: contractOf("apple-calendar", "create_event"),
        definitionId: "apple-calendar",
        effect: "write",
        operation: "create_event",
      },
    ]);
  });

  it("never lets a read-only connection's change reach the helper", async () => {
    const harness = await dataHarness();
    await harness.invokeApp("reminder-read-only", {
      access: "read",
      arguments: { title: "Call Ada" },
      definitionId: "apple-reminders",
      operation: "create_reminder",
    });
    await vi.waitFor(
      () =>
        expect(invokeResultOf(harness.hostStream, "reminder-read-only")?.result).toEqual({
          code: "failed",
          kind: "error",
          message: "This app is read only.",
        }),
      waitLong,
    );
    expect(harness.helper.params("data.invoke")).toEqual([]);
  });

  it("reports a change lost when the helper quit as possibly made, and never repeats it", async () => {
    const harness = await dataHarness();
    harness.helper.state.grants = allGranted;
    harness.helper.state.answer = () => "quits";

    await harness.invokeApp("reminder-lost", {
      access: "read-write",
      arguments: { title: "Call Ada" },
      definitionId: "apple-reminders",
      operation: "create_reminder",
    });

    await vi.waitFor(
      () =>
        expect(invokeResultOf(harness.hostStream, "reminder-lost")?.result).toMatchObject({
          code: "outcome-unknown",
          kind: "error",
        }),
      waitLong,
    );
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(harness.helper.params("data.invoke")).toHaveLength(1);
  });

  it("reports a read lost when the helper quit as a plain failure", async () => {
    const harness = await dataHarness();
    harness.helper.state.grants = allGranted;
    harness.helper.state.answer = () => "quits";

    await harness.invokeApp("events-lost", {
      access: "read",
      arguments: { end: "2026-10-02", start: "2026-10-01" },
      definitionId: "apple-calendar",
      operation: "list_events",
    });

    await vi.waitFor(
      () =>
        expect(invokeResultOf(harness.hostStream, "events-lost")?.result).toMatchObject({
          code: "failed",
          kind: "error",
        }),
      waitLong,
    );
  });

  it("reports a change the helper never answered as possibly made once its deadline passes", async () => {
    const harness = await dataHarness();
    harness.helper.state.grants = allGranted;
    harness.helper.state.answer = () => "never answers";

    await harness.invokeApp("event-silent", {
      access: "read-write",
      arguments: { id: "E1@1790000000" },
      definitionId: "apple-calendar",
      operation: "delete_event",
      // The helper must receive the call before its deadline even under suite load.
      timeoutMs: 2_000,
    });

    await vi.waitFor(
      () =>
        expect(invokeResultOf(harness.hostStream, "event-silent")?.result).toMatchObject({
          code: "outcome-unknown",
          kind: "error",
        }),
      waitLong,
    );
    expect(harness.helper.params("data.invoke")).toHaveLength(1);
  });

  it("has its Runner look again once the person answers macOS, rather than on its next round", async () => {
    const harness = await dataHarness();
    await vi.waitFor(
      () =>
        expect(appStatus(harness.hostStream, "apple-calendar")?.[0]).toMatchObject({
          state: "permission-required",
        }),
      waitLong,
    );
    // The person allows full access in the dialog macOS shows.
    harness.helper.state.grants = { ...harness.helper.state.grants, calendars: "granted" };
    const probes = harness.helper.params("data.status").length;

    // As the setup guide does once macOS has been answered.
    await expect(harness.appleData.requestDataGrant("calendars")).resolves.toMatchObject({
      calendars: "granted",
    });
    harness.computerUse.announceGrantsChanged();

    // The status cadence here is an hour, so only the announcement can do it.
    await vi.waitFor(
      () =>
        expect(appStatus(harness.hostStream, "apple-calendar")?.map(({ state }) => state)).toEqual([
          "ready",
          "ready",
          "ready",
          "ready",
          "ready",
        ]),
      waitLong,
    );
    expect(harness.helper.params("data.status").length).toBeGreaterThan(probes);
    expect(harness.helper.commands).not.toContain("/usr/bin/open");
  });

  /** As the channel refuses while a helper that also sends is installed. */
  const channelHarness = async (bundles: ReturnType<typeof computerUseBundles>) => {
    const harness = await dataHarness({ computerUse: bundles });
    harness.helper.state.answer = () =>
      bundles.installed(harness.home) >= computerUseHelperProtocolVersion
        ? { result: { key: "cdl_one", sentAt: "2026-09-22T10:00:00Z" } }
        : { error: { code: "incompatible-version", message: "Still the earlier helper's." } };
    return harness;
  };
  const reply = { accountId: "account", key: "cdl_one", owner: "cha_one", text: "Hi", to: "+1555" };

  it("replaces a computer use helper that can still send iMessages, then sends once", async () => {
    const bundles = computerUseBundles(11);
    const harness = await channelHarness(bundles);
    await expect(harness.bridge.imessageSend(reply)).resolves.toMatchObject({ key: "cdl_one" });
    expect(bundles.installed(harness.home)).toBe(computerUseHelperProtocolVersion);
    expect(harness.helper.params("imessage.send")).toEqual([reply, reply]);
    expect(bundles.commands).toContain("Opensteer Computer Use --prepare-replacement");
    expect(bundles.commands.some((command) => command.startsWith("open"))).toBe(false);
  });

  it("sends nothing while that helper is in use, and does not keep asking it to go", async () => {
    const bundles = computerUseBundles(11, { inUse: true });
    const harness = await channelHarness(bundles);
    for (let attempt = 0; attempt < 3; attempt += 1)
      await expect(harness.bridge.imessageSend(reply)).rejects.toMatchObject({
        code: "incompatible-version",
      });
    expect(bundles.installed(harness.home)).toBe(11);
    expect(
      bundles.commands.filter((command) => command.endsWith("--prepare-replacement")),
    ).toHaveLength(1);
    // Anything else the helper serves is not the channel's business.
    await expect(
      harness.bridge.pluginsMcp(
        { message: { id: 1, jsonrpc: "2.0", method: "ping" }, pluginId: "apple-contacts" },
        { deadline: Date.now() + 5_000 },
      ),
    ).rejects.toMatchObject({ code: "incompatible-version" });
  });

  it("says it can serve plugins whatever the grants, until its helper or the desktop cannot", async () => {
    const harness = await dataHarness({ installed: false, running: false });
    const changed = vi.fn();
    const { bridge } = harness;
    await bridge.dataGrants();
    expect(bridge.servesPlugins()).toBe(true);
    bridge.onServesPluginsChanged(changed);

    // The Host went away and came back: the Runner let the bridge go, and the desktop is as it was.
    bridge.releaseSessions();
    await bridge.dataGrants();
    expect(changed).not.toHaveBeenCalled();

    // A newer Opensteer's helper is installed, which this desktop cannot speak to.
    await mkdir(path.join(harness.helper.installedAppPath, "Contents"), { recursive: true });
    await writeFile(path.join(harness.helper.installedAppPath, "Contents", "Info.plist"), "{}");
    harness.helper.state.protocolVersion = 99;
    await bridge.dataGrants().catch(() => undefined);
    expect(bridge.servesPlugins()).toBe(false);
    harness.helper.state.protocolVersion = 1;
    await bridge.dataGrants();
    expect(bridge.servesPlugins()).toBe(true);
    expect(changed).toHaveBeenCalledTimes(2);

    // The desktop quits; nobody asks this Runner anything in between.
    await harness.computerUse.stop();
    await vi.waitFor(() => expect(bridge.servesPlugins()).toBe(false), waitLong);
    expect(changed).toHaveBeenCalledTimes(3);
  });
});

describe.skipIf(!onMac)("the helper connection's lifetime", () => {
  it("reports a Mac where computer use was never set up without installing or launching anything", async () => {
    const harness = await lifetimeHarness({ installed: false, running: false });

    await expect(harness.probe()).resolves.toEqual({
      permissions: { accessibility: "denied", screenRecording: "denied" },
    });

    harness.computerUse.announceGrantsChanged();

    await expect(harness.probe()).resolves.toEqual({
      permissions: { accessibility: "denied", screenRecording: "denied" },
    });
    expect(harness.helper.commands).not.toContain("/usr/bin/ditto");
    expect(harness.helper.commands).not.toContain("/usr/bin/open");
    expect(harness.helper.methods).toEqual([]);
  });

  it("lets an idle connection go, then answers from the grants the helper last reported", async () => {
    const harness = await lifetimeHarness({ idleDisconnectMs: 50 });
    await expect(harness.probe()).resolves.toMatchObject({
      permissions: { accessibility: "granted", screenRecording: "granted" },
    });
    // Nothing asked of the helper since the probe: the connection is idle, so
    // it goes, and the helper can reach its own idle quit.
    await harness.observe();
    await harness.close();
    await vi.waitFor(() => expect(harness.helper.connections()).toBe(0), { timeout: 2_000 });

    await harness.helper.offline();
    harness.helper.state.permissions = { accessibility: "denied", screenRecording: "denied" };
    const hellos = harness.helper.methods.filter((method) => method === "hello").length;
    await expect(harness.probe()).resolves.toEqual({
      computerUseVersion: 2,
      permissions: { accessibility: "granted", screenRecording: "granted" },
    });
    // A readiness probe does not bring an asleep helper back.
    expect(harness.helper.methods.filter((method) => method === "hello")).toHaveLength(hellos);
    expect(harness.helper.commands).not.toContain("/usr/bin/open");
  });

  it.each([false, true])(
    "reads changed computer-use permissions after the connection idles (helper quit: %s)",
    async (quit) => {
      const harness = await lifetimeHarness({ idleDisconnectMs: 50 });
      harness.helper.state.permissions = { accessibility: "denied", screenRecording: "denied" };
      await expect(harness.probe()).resolves.toEqual({
        computerUseVersion: 2,
        permissions: { accessibility: "denied", screenRecording: "denied" },
      });
      await vi.waitFor(() => expect(harness.helper.connections()).toBe(0), { timeout: 2_000 });
      if (quit) await harness.helper.stop();
      const hellos = harness.helper.methods.filter((method) => method === "hello").length;
      harness.helper.state.permissions = { accessibility: "granted", screenRecording: "granted" };

      harness.computerUse.announceGrantsChanged();

      await expect(harness.probe()).resolves.toEqual({
        computerUseVersion: 2,
        permissions: { accessibility: "granted", screenRecording: "granted" },
      });
      expect(harness.helper.methods.filter((method) => method === "hello")).toHaveLength(
        hellos + 1,
      );
      expect(harness.helper.commands.filter((command) => command === "/usr/bin/open")).toHaveLength(
        quit ? 1 : 0,
      );
    },
  );

  // Failure: idle-disconnect removes a negotiated capability or makes a later owner open refuse without reconnecting.
  it("keeps negotiated owner support while idle and wakes the helper on owner open", async () => {
    const harness = await lifetimeHarness({ idleDisconnectMs: 30, ownerViewVersion: 3 });
    await expect(harness.probe()).resolves.toMatchObject({ ownerViewVersion: 3 });
    await vi.waitFor(() => expect(harness.helper.connections()).toBe(0), { timeout: 2_000 });
    const hellos = harness.helper.methods.filter((method) => method === "hello").length;
    await expect(harness.probe()).resolves.toMatchObject({ ownerViewVersion: 3 });
    expect(harness.helper.methods.filter((method) => method === "hello")).toHaveLength(hellos);
    const authority = {
      viewId: `cvw_${globalThis.crypto.randomUUID()}`,
      generation: 1,
      leaseDurationMs: 600_000,
    };
    await expect(
      harness.call("view.open", {
        ...authority,
        target: {
          kind: "app",
          app: notesIdentity,
          windowId: "win_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        },
      }),
    ).resolves.toMatchObject({ state: "ready" });
    expect(harness.helper.methods.filter((method) => method === "hello")).toHaveLength(hellos + 1);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 80));
    expect(harness.helper.connections()).toBe(1);
    await harness.call("view.close", authority);
    await vi.waitFor(() => expect(harness.helper.connections()).toBe(0), { timeout: 2_000 });
  });

  // Failure: an agent's computer_use call on a Mac whose helper connection idled (or whose
  // helper quit) is refused, or answered from the last report instead of the helper.
  it.each([false, true])(
    "connects the helper for an agent's call after the connection idles (helper quit: %s)",
    async (quit) => {
      const harness = await lifetimeHarness({ idleDisconnectMs: 30 });
      await harness.probe();
      await vi.waitFor(() => expect(harness.helper.connections()).toBe(0), { timeout: 2_000 });
      if (quit) await harness.helper.stop();
      const hellos = harness.helper.methods.filter((method) => method === "hello").length;

      await expect(harness.observe()).resolves.toMatchObject({
        observation: { snapshot: "obs-1" },
      });

      expect(harness.helper.methods.filter((method) => method === "hello")).toHaveLength(
        hellos + 1,
      );
      expect(harness.helper.methods.slice(-2)).toEqual(["session.open", "session.observe"]);
      expect(harness.helper.commands.filter((command) => command === "/usr/bin/open")).toHaveLength(
        quit ? 1 : 0,
      );
      await harness.close();
    },
  );

  it("holds the connection while any session is open, however long it is idle", async () => {
    const harness = await lifetimeHarness({ idleDisconnectMs: 30 });
    await harness.observe();

    await new Promise((resolvePromise) => setTimeout(resolvePromise, 150));
    expect(harness.helper.connections()).toBe(1);

    await harness.close();
    await vi.waitFor(() => expect(harness.helper.connections()).toBe(0), { timeout: 2_000 });
  });

  it("retains a removed listener's cleanup until its session closes", async () => {
    const harness = await lifetimeHarness({});
    await harness.observe();
    const closing = gate();
    harness.helper.state.closeGate = closing.waiting;
    const receipt = harness.computerUse.workerDisconnected(harness.deploymentId);
    await harness.computerUse.stopForSlot(harness.deploymentId);
    await vi.waitFor(() => expect(harness.helper.methods).toContain("session.close"));
    expect(harness.computerUse.workerDisconnected(harness.deploymentId)).toBe(receipt);
    const started = vi.fn();
    const replacement = harness.computerUse.startForSlot(harness.deploymentId).then(started);
    await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
    expect(started).not.toHaveBeenCalled();

    closing.release();
    await expect(receipt.settled).resolves.toBe(true);
    await replacement;
    expect(started).toHaveBeenCalledWith(expect.objectContaining({ url: expect.any(URL) }));
  });

  it("keeps native cleanup owned after the initiating slot is disposed", async () => {
    const harness = await lifetimeHarness({});
    await harness.observe();
    harness.helper.state.closeFails = true;
    const closes = () =>
      harness.helper.methods.filter((method) => method === "session.close").length;
    const before = closes();

    await harness.computerUse.stopForSlot(harness.deploymentId);
    await vi.waitFor(() => expect(closes()).toBe(before + 1));
    harness.helper.state.closeFails = false;
    const replacement = await harness.startSlot("dep_3f1a2b4c-5d6e-4f80-9a1b-2c3d4e5f6072");
    await expect(
      replacement.call("session.open", {
        sessionId: harness.sessionId,
        threadTitle: "Too early",
      }),
    ).resolves.toMatchObject({ error: { code: "no-session" } });

    await vi.waitFor(() => expect(closes()).toBe(before + 2), { timeout: 3_000 });
    await expect(
      replacement.call("session.open", {
        sessionId: harness.sessionId,
        threadTitle: "Replacement",
      }),
    ).resolves.toEqual({ sessionId: harness.sessionId });
  });

  it("waits for a removed slot's exact drain before reopening that worker lifetime", async () => {
    const harness = await lifetimeHarness({});
    await harness.observe();
    harness.helper.state.closeFails = true;
    const closes = () =>
      harness.helper.methods.filter((method) => method === "session.close").length;
    const before = closes();

    await harness.computerUse.stopForSlot(harness.deploymentId);
    await vi.waitFor(() => expect(closes()).toBe(before + 1));
    const restarted = vi.fn();
    const restarting = harness.computerUse.startForSlot(harness.deploymentId).then((bridge) => {
      restarted();
      return bridge;
    });
    await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
    expect(restarted).not.toHaveBeenCalled();

    harness.helper.state.closeFails = false;
    await vi.waitFor(() => expect(closes()).toBe(before + 2), { timeout: 3_000 });
    const bridge = await restarting;
    expect(bridge).not.toBeNull();
    expect(restarted).toHaveBeenCalledOnce();
  });
});

describe.skipIf(!onMac)("Locked Use helper lifecycle", () => {
  it("does not put native status discovery on ordinary bridge startup", async () => {
    const status = gate();
    const lockedUseRun = vi.fn<LockedUseProcess>(async (_file, arguments_) => {
      expect(arguments_).toEqual(["status"]);
      await status.waiting;
      return {
        stderr: "",
        stdout: JSON.stringify({ state: "disabled", detail: "Locked Use is disabled." }),
      };
    });

    const harness = await lifetimeHarness({ lockedUseRun, teamId: "ABCDE12345" });

    expect(harness.computerUse).toBeDefined();
    expect(lockedUseRun).toHaveBeenCalledTimes(1);
    status.release();
    await expect(harness.computerUse.lockedUseStatus()).resolves.toMatchObject({
      state: "disabled",
    });
  });

  it("restarts and renegotiates an already-running helper after opt-in", async () => {
    let installed = false;
    const lockedUseRun = vi.fn<LockedUseProcess>(async (_file, arguments_) => {
      const command = arguments_[0];
      if (command === "install") installed = true;
      return {
        stderr: "",
        stdout: JSON.stringify({
          state: installed ? "enabled" : "disabled",
          detail: installed ? "Locked Use is enabled." : "Locked Use is disabled.",
        }),
      };
    });
    const harness = await lifetimeHarness({
      idleDisconnectMs: 30,
      lockedUseRun,
      lockedUseVersion: 1,
      teamId: "ABCDE12345",
    });
    await harness.probe();
    const hellos = harness.helper.methods.filter((method) => method === "hello").length;
    const exiting = gate();
    harness.helper.state.exitGate = exiting.waiting;
    let settled = false;
    const enabling = harness.computerUse.setLockedUse(true).finally(() => {
      settled = true;
    });

    await vi.waitFor(() => expect(harness.helper.methods).toContain("helper.exit"));
    await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
    expect(settled).toBe(false);
    expect(harness.helper.methods.filter((method) => method === "hello")).toHaveLength(hellos);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      exiting.release();

      await expect(enabling).resolves.toEqual({
        state: "enabled",
        detail: "Locked Use is enabled.",
      });

      expect(lockedUseRun).toHaveBeenCalledWith(expect.any(String), ["install"], 5 * 60_000);
      expect(harness.helper.methods).toContain("helper.exit");
      expect(harness.helper.methods.filter((method) => method === "hello")).toHaveLength(
        hellos + 1,
      );
      expect(harness.helper.methods.at(-1)).toBe("hello");

      await vi.advanceTimersByTimeAsync(150);
      expect(harness.helper.connections()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports repair instead of enabled when the restarted helper cannot negotiate v1", async () => {
    const lockedUseRun = vi.fn<LockedUseProcess>(async () => ({
      stderr: "",
      stdout: JSON.stringify({ state: "enabled", detail: "Locked Use is enabled." }),
    }));
    const harness = await lifetimeHarness({ lockedUseRun, teamId: "ABCDE12345" });
    await harness.probe();

    await expect(harness.computerUse.setLockedUse(true)).resolves.toMatchObject({
      state: "repair-required",
    });
    expect(harness.helper.methods).toContain("helper.exit");
  });

  it("retries a transient qualification failure and recovers the existing slot", async () => {
    const lockedUseRun = vi.fn<LockedUseProcess>(async () => ({
      stderr: "",
      stdout: JSON.stringify({ state: "enabled", detail: "Locked Use is enabled." }),
    }));
    const harness = await lifetimeHarness({
      launchFails: true,
      lockedUseRun,
      lockedUseVersion: 1,
      running: false,
      teamId: "ABCDE12345",
    });

    await vi.waitFor(async () => {
      await expect(harness.computerUse.lockedUseStatus()).resolves.toMatchObject({
        state: "repair-required",
        detail: expect.stringContaining("could not start"),
      });
    });
    await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));

    await harness.helper.start();
    await harness.computerUse.startForSlot("dep_2f1a2b4c-5d6e-4f80-9a1b-2c3d4e5f6071");

    await vi.waitFor(async () => {
      await expect(harness.computerUse.lockedUseStatus()).resolves.toEqual({
        state: "enabled",
        detail: "Locked Use is enabled.",
      });
    });
    expect(harness.helper.methods).toContain("hello");
  });

  it("clears a transient qualification failure on a later healthy handshake", async () => {
    const lockedUseRun = vi.fn<LockedUseProcess>(async () => ({
      stderr: "",
      stdout: JSON.stringify({ state: "enabled", detail: "Locked Use is enabled." }),
    }));
    const harness = await lifetimeHarness({
      launchFails: true,
      lockedUseRun,
      lockedUseVersion: 1,
      running: false,
      teamId: "ABCDE12345",
    });

    await vi.waitFor(async () => {
      await expect(harness.computerUse.lockedUseStatus()).resolves.toMatchObject({
        state: "repair-required",
      });
    });
    await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));

    await harness.helper.start();
    await expect(harness.probe()).resolves.toMatchObject({
      permissions: { accessibility: "granted", screenRecording: "granted" },
    });
    await expect(harness.computerUse.lockedUseStatus()).resolves.toEqual({
      state: "enabled",
      detail: "Locked Use is enabled.",
    });
  });

  it("ignores a successful qualification settlement once shutdown has begun", async () => {
    const lockedUseRun = vi.fn<LockedUseProcess>(async () => ({
      stderr: "",
      stdout: JSON.stringify({ state: "enabled", detail: "Locked Use is enabled." }),
    }));
    const harness = await lifetimeHarness({
      exitTimeoutMs: 200,
      launchFails: true,
      lockedUseRun,
      lockedUseVersion: 1,
      running: false,
      teamId: "ABCDE12345",
    });

    let beforeShutdown: Awaited<ReturnType<ComputerUseService["lockedUseStatus"]>> | undefined;
    await vi.waitFor(async () => {
      beforeShutdown = await harness.computerUse.lockedUseStatus();
      expect(beforeShutdown).toMatchObject({
        state: "repair-required",
        detail: expect.stringContaining("could not start"),
      });
    });
    await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));

    await harness.helper.start();
    const hello = gate();
    harness.helper.state.helloGate = hello.waiting;
    await harness.computerUse.startForSlot("dep_4f1a2b4c-5d6e-4f80-9a1b-2c3d4e5f6073");
    await vi.waitFor(() => expect(harness.helper.methods).toContain("hello"));

    // `requestExit` deliberately replaces an establishing socket. The fake's
    // held hello still resolves successfully after the stop fence, exercising
    // both the retired qualification and the shutdown control connection.
    harness.helper.state.exit = "never answers";
    const stopping = harness.computerUse.stop();
    hello.release();
    await vi.waitFor(() => expect(harness.helper.state.helloSettlements).toContain("success"));
    await stopping;
    await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));

    expect(harness.helper.state.helloSettlements).toContain("success");
    await expect(harness.computerUse.lockedUseStatus()).resolves.toEqual(beforeShutdown);
  });

  it("ignores a rejected qualification settlement once shutdown has begun", async () => {
    const status = gate();
    const hello = gate();
    const lockedUseRun = vi.fn<LockedUseProcess>(async () => {
      await status.waiting;
      return {
        stderr: "",
        stdout: JSON.stringify({ state: "enabled", detail: "Locked Use is enabled." }),
      };
    });
    const harness = await lifetimeHarness({
      exitTimeoutMs: 200,
      lockedUseRun,
      lockedUseVersion: 1,
      teamId: "ABCDE12345",
    });
    harness.helper.state.helloFails = true;
    harness.helper.state.helloGate = hello.waiting;
    status.release();
    await vi.waitFor(() => expect(harness.helper.methods).toContain("hello"));

    harness.helper.state.exit = "never answers";
    const stopping = harness.computerUse.stop();
    hello.release();
    await vi.waitFor(() => expect(harness.helper.state.helloSettlements).toContain("failure"));
    await stopping;
    await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));

    expect(harness.helper.state.helloSettlements).toContain("failure");
    await expect(harness.computerUse.lockedUseStatus()).resolves.toEqual({
      state: "enabled",
      detail: "Locked Use is enabled.",
    });
  });

  it("never requalifies the old runtime when another Desktop keeps the shared helper", async () => {
    let installed = false;
    const lockedUseRun = vi.fn<LockedUseProcess>(async (_file, arguments_) => {
      if (arguments_[0] === "install") installed = true;
      return {
        stderr: "",
        stdout: JSON.stringify({
          state: installed ? "enabled" : "disabled",
          detail: installed ? "Locked Use is enabled." : "Locked Use is disabled.",
        }),
      };
    });
    const harness = await lifetimeHarness({
      lockedUseRun,
      lockedUseVersion: 1,
      teamId: "ABCDE12345",
    });
    harness.helper.state.exit = "stays";
    const hellos = harness.helper.methods.filter((method) => method === "hello").length;
    expect(hellos).toBe(0);

    await expect(harness.computerUse.setLockedUse(true)).resolves.toMatchObject({
      state: "repair-required",
      detail: expect.stringContaining("another Opensteer"),
    });

    // The one hello belongs to the no-launch exit probe. There is no second
    // handshake that could mistake the still-running old runtime for a repair.
    expect(harness.helper.methods.filter((method) => method === "hello")).toHaveLength(hellos + 1);
    expect(harness.exitOutcomes()).toContain("staying");
    await expect(harness.computerUse.lockedUseStatus()).resolves.toMatchObject({
      state: "repair-required",
      detail: expect.stringContaining("another Opensteer"),
    });
    await harness.computerUse.startForSlot("dep_2f1a2b4c-5d6e-4f80-9a1b-2c3d4e5f6071");
    await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
    expect(harness.helper.methods.filter((method) => method === "hello")).toHaveLength(hellos + 1);
    await expect(harness.probe()).resolves.toMatchObject({
      permissions: { accessibility: "granted", screenRecording: "granted" },
    });
    await expect(harness.computerUse.lockedUseStatus()).resolves.toMatchObject({
      state: "repair-required",
      detail: expect.stringContaining("another Opensteer"),
    });
  });
});

describe.skipIf(!onMac)("quitting this app", () => {
  it("never publishes a helper whose construction finishes after shutdown", async () => {
    const harness = await lifetimeHarness({ running: false });
    const install = gate();
    harness.helper.state.installGate = install.waiting;
    const pending = harness.computerUse.permissions().then(
      () => null,
      (error: unknown) => error,
    );
    await vi.waitFor(() => expect(harness.helper.commands).toContain("/usr/bin/plutil"));

    // Shutdown is not held hostage by installation. When that older work
    // resumes, it must observe the stop fence before constructing or
    // publishing a client that nobody will own or close.
    await harness.computerUse.stop();
    expect(harness.helper.connections()).toBe(0);
    install.release();

    await expect(pending).resolves.toMatchObject({
      code: "failed",
      message: "Computer use is shutting down on this Mac.",
    });
    await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
    expect(harness.helper.methods).toEqual([]);
    expect(harness.helper.commands).not.toContain("/usr/bin/open");
    expect(harness.helper.connections()).toBe(0);
    await expect(harness.computerUse.permissions()).rejects.toThrow(
      "Computer use is shutting down on this Mac.",
    );
  });

  it("asks the helper it used to exit, after the bridges close, and then closes", async () => {
    const harness = await lifetimeHarness({});
    await harness.observe();

    await harness.computerUse.stop();

    expect(harness.helper.methods.at(-1)).toBe("helper.exit");
    expect(harness.exitOutcomes()).toEqual(["exiting"]);
    expect(harness.helper.connections()).toBe(0);
    expect(harness.helper.commands).not.toContain("/usr/bin/open");
  });

  it("reconnects to ask a helper whose idle connection it let go, never launching one", async () => {
    const harness = await lifetimeHarness({ idleDisconnectMs: 30 });
    await harness.probe();
    await vi.waitFor(() => expect(harness.helper.connections()).toBe(0), { timeout: 2_000 });
    const hellos = harness.helper.methods.filter((method) => method === "hello").length;

    await harness.computerUse.stop();

    expect(harness.helper.methods.filter((method) => method === "hello")).toHaveLength(hellos + 1);
    expect(harness.helper.methods.at(-1)).toBe("helper.exit");
    expect(harness.exitOutcomes()).toEqual(["exiting"]);
    expect(harness.helper.commands).not.toContain("/usr/bin/open");
  });

  it("launches nothing to stop a helper that already quit on its own", async () => {
    const harness = await lifetimeHarness({ idleDisconnectMs: 30 });
    await harness.probe();
    await vi.waitFor(() => expect(harness.helper.connections()).toBe(0), { timeout: 2_000 });
    await harness.helper.offline();
    const methods = harness.helper.methods.length;

    await harness.computerUse.stop();

    expect(harness.helper.methods).toHaveLength(methods);
    expect(harness.helper.commands).not.toContain("/usr/bin/open");
    expect(harness.exitOutcomes()).toEqual(["not-running"]);
  });

  it("says when the helper stays because another Opensteer app still uses it", async () => {
    const harness = await lifetimeHarness({});
    await harness.probe();
    harness.helper.state.exit = "stays";

    await harness.computerUse.stop();

    expect(harness.exitOutcomes()).toEqual(["staying"]);
  });

  it("never waits on a helper that does not answer past its limit", async () => {
    const harness = await lifetimeHarness({ exitTimeoutMs: 100 });
    await harness.observe();
    harness.helper.state.exit = "never answers";

    const started = performance.now();
    await harness.computerUse.stop();
    const elapsed = performance.now() - started;

    // Its own frame wait would be the deadline plus 1.5 s of grace.
    expect(elapsed).toBeLessThan(1_000);
    expect(harness.exitOutcomes()).toHaveLength(1);
    expect(["unanswered", "failed"]).toContain(harness.exitOutcomes()[0]);
    expect(harness.helper.connections()).toBe(0);
  });

  it.each(["quit-completely", "restart-to-update"] as const)(
    "is asked by the desktop's shutdown on %s",
    async (reason) => {
      const harness = await lifetimeHarness({});
      await harness.observe();
      const application = Object.assign(new EventEmitter(), { exit: vi.fn() });
      const signals = new Map(
        (["SIGINT", "SIGTERM"] as const).map((name) => [name, process.listeners(name)]),
      );
      cleanups.push(async () => {
        for (const [name, existing] of signals)
          for (const listener of process.listeners(name))
            if (!existing.includes(listener)) process.removeListener(name, listener);
      });
      const shutdown = new DesktopShutdown({
        application: application as unknown as Pick<App, "on" | "exit">,
        power: new EventEmitter() as unknown as Pick<PowerMonitor, "on">,
        log: () => undefined,
      });
      shutdown.add(computerUseShutdownStep(harness.computerUse));
      const install = vi.fn();

      if (reason === "quit-completely") shutdown.request(reason);
      else void shutdown.requestUpdate(install).catch(() => undefined);

      await vi.waitFor(
        () => expect(reason === "quit-completely" ? application.exit : install).toHaveBeenCalled(),
        { timeout: 5_000 },
      );
      expect(harness.helper.methods).toContain("helper.exit");
      expect(harness.exitOutcomes()).toEqual(["exiting"]);
    },
  );
});

describe.skipIf(!onMac)("one deadline from the bridge frame to the helper frame", () => {
  it("forwards only what is left after a slow installation", async () => {
    const harness = await lifetimeHarness({ running: false });
    const install = gate();
    harness.helper.state.installGate = install.waiting;

    const opened = harness.call(
      "session.open",
      { sessionId: harness.sessionId, threadTitle: null },
      5_000,
    );
    await vi.waitFor(() => expect(harness.helper.commands).toContain("/usr/bin/plutil"));
    // Installing took 1.2 s of the Runner's five.
    harness.clock.at += 1_200;
    install.release();

    await expect(opened).resolves.toEqual({ sessionId: harness.sessionId });
    expect(harness.helper.frames).toEqual([
      expect.objectContaining({ method: "hello", timeoutMs: 3_800 }),
      expect.objectContaining({ method: "session.open", timeoutMs: 3_800 }),
    ]);
  });

  it("writes nothing to the helper when installing outlasts the deadline", async () => {
    const harness = await lifetimeHarness({ running: false });
    const install = gate();
    harness.helper.state.installGate = install.waiting;

    const opened = harness.call(
      "session.open",
      { sessionId: harness.sessionId, threadTitle: null },
      5_000,
    );
    await vi.waitFor(() => expect(harness.helper.commands).toContain("/usr/bin/plutil"));
    harness.clock.at += 6_000;
    install.release();

    // Not done, and said so: the session was never opened on the Mac.
    await expect(opened).resolves.toMatchObject({
      error: { code: "failed", message: "The request ran out of time before it reached the Mac." },
    });
    expect(harness.helper.methods).toEqual([]);
    expect(harness.helper.commands).not.toContain("/usr/bin/open");

    // The session is not held for a Run that never got it: the next open,
    // with time to spare, goes through.
    harness.helper.state.installGate = null;
    await expect(
      harness.call("session.open", { sessionId: harness.sessionId, threadTitle: null }, 5_000),
    ).resolves.toEqual({ sessionId: harness.sessionId });
  });
});

function gate(): { readonly release: () => void; readonly waiting: Promise<void> } {
  let release: () => void = () => undefined;
  const waiting = new Promise<void>((resolvePromise) => {
    release = resolvePromise;
  });
  return { release, waiting };
}

async function connectComputerUseBridge(bridge: { readonly token: string; readonly url: URL }) {
  const socket = new WebSocket(bridge.url, {
    headers: { authorization: `Bearer ${bridge.token}` },
  });
  await new Promise<void>((resolvePromise, rejectPromise) => {
    socket.once("open", resolvePromise);
    socket.once("error", rejectPromise);
  });
  const events: unknown[] = [];
  socket.on("message", (data: Buffer) => {
    const frame = JSON.parse(data.toString("utf8")) as { readonly kind?: string };
    if (frame.kind === "event") events.push(frame);
  });
  let nextId = 1;
  return {
    call: async (method: string, params: unknown, timeoutMs = 5_000): Promise<unknown> => {
      const id = nextId++;
      return await new Promise<unknown>((resolvePromise) => {
        const onMessage = (data: Buffer): void => {
          const answer = JSON.parse(data.toString("utf8")) as {
            readonly id?: number;
            readonly error?: unknown;
            readonly result?: unknown;
          };
          if (answer.id !== id) return;
          socket.off("message", onMessage);
          resolvePromise(answer.error ? answer : answer.result);
        };
        socket.on("message", onMessage);
        socket.send(JSON.stringify({ id, kind: "request", method, params, timeoutMs }));
      });
    },
    close: () => socket.close(),
    events,
  };
}

/**
 * Desktop main's service with a fake helper, and one Runner's raw bridge
 * socket, for what the helper connection does between requests.
 */
async function lifetimeHarness(options: {
  readonly exitTimeoutMs?: number;
  readonly idleDisconnectMs?: number;
  readonly launchFails?: boolean;
  readonly lockedUseRun?: LockedUseProcess;
  readonly lockedUseVersion?: 1;
  readonly ownerViewVersion?: number;
  readonly installed?: boolean;
  readonly running?: boolean;
  readonly teamId?: string | null;
}) {
  // A Unix socket path must stay under about a hundred bytes.
  const home = await mkdtemp(path.join(process.platform === "darwin" ? "/tmp" : tmpdir(), "oscu-"));
  cleanups.push(async () => rm(home, { force: true, recursive: true }));
  const helper = await fakeHelper(home, {
    ...(options.lockedUseVersion === undefined
      ? {}
      : { lockedUseVersion: options.lockedUseVersion }),
    ...(options.ownerViewVersion === undefined
      ? {}
      : { ownerViewVersion: options.ownerViewVersion }),
    ...(options.installed === undefined ? {} : { installed: options.installed }),
    ...(options.running === undefined ? {} : { running: options.running }),
    ...(options.teamId === undefined ? {} : { teamId: options.teamId }),
  });
  if (options.launchFails) helper.state.launchFails = true;
  cleanups.push(async () => helper.stop());
  // Desktop main's clock, still unless a test moves it, so every deadline and
  // every `timeoutMs` a helper frame carries is exact.
  const clock = { at: 1_000 };
  const log = vi.fn((_event: string, _fields?: Readonly<Record<string, string>>) => undefined);
  const computerUse = new ComputerUseService({
    appBundleId: "com.opensteer.desktop",
    appVersion: "0.0.0",
    bundledHelperPath: () => helper.bundledAppPath,
    homeDirectory: home,
    ...(options.exitTimeoutMs === undefined ? {} : { exitTimeoutMs: options.exitTimeoutMs }),
    ...(options.idleDisconnectMs === undefined
      ? {}
      : { idleDisconnectMs: options.idleDisconnectMs }),
    ...(options.lockedUseRun === undefined ? {} : { lockedUseRun: options.lockedUseRun }),
    log,
    now: () => clock.at,
    platform: "darwin",
    run: helper.run,
    teamId: options.teamId ?? null,
  });
  cleanups.push(async () => computerUse.stop());
  const deploymentId = "dep_2f1a2b4c-5d6e-4f80-9a1b-2c3d4e5f6071";
  const bridge = await computerUse.startForSlot(deploymentId);
  if (!bridge) throw new Error("The bridge did not start");
  const runner = await connectComputerUseBridge(bridge);
  cleanups.push(async () => runner.close());
  const { call, events } = runner;
  const sessionId = ComputerUseSessionIdSchema.parse(`cus_${globalThis.crypto.randomUUID()}`);
  return {
    call,
    clock,
    computerUse,
    deploymentId,
    events,
    close: async () => await call("session.close", { sessionId }),
    helper,
    startSlot: async (nextDeploymentId: string) => {
      const next = await computerUse.startForSlot(nextDeploymentId);
      if (!next) throw new Error("The bridge did not start");
      const connected = await connectComputerUseBridge(next);
      cleanups.push(async () => connected.close());
      return connected;
    },
    /** What the helper's exit request came to, as desktop main logged it. */
    exitOutcomes: () =>
      log.mock.calls
        .filter(([event]) => event === "desktop.computer-use.helper-exit")
        .map(([, fields]) => fields?.outcome),
    sessionId,
    observe: async () => {
      await call("session.open", { sessionId, threadTitle: null });
      return await call("session.observe", {
        app: { access: "read", identity: notesIdentity },
        includeScreenshot: true,
        window: "window-1",
        sessionId,
      });
    },
    probe: async () => await call("permissions.get", {}),
  };
}

function deployment(name: string, canonicalOrigin: string) {
  const now = "2026-08-11T10:00:00.000Z";
  return DeploymentConnectionSchema.parse({
    authority: testDiscoveryEnvelope({
      canonicalOrigin,
      deploymentId: createId("deployment"),
      deploymentShape: { kind: "personal" as const },
      hostInstanceId: createId("hostInstance") as HostInstanceId,
      hostKey: { algorithm: "Ed25519" },
    }),
    bootstrapMethods: ["password"],
    createdAt: now,
    endpoints: [{ kind: "canonical", origin: canonicalOrigin, verifiedAt: now }],
    kind: "personal",
    lastUsedAt: null,
    name,
    reachability: "canonical",
    source: { kind: "manual" },
    updatedAt: now,
  });
}

const notesIdentity = { bundleId: "com.apple.Notes", displayName: "Notes", teamId: null } as const;
const notesIcon = "iVBORw0KGgo=";
const observation = {
  app: notesIdentity,
  capturedAt: "2026-09-21T12:00:00.000Z",
  elementCount: 1,
  focusChanged: false,
  geometry: { height: 600, width: 900 },
  snapshot: "obs-1",
  screenshot: null,
  tree: '[0] window "Notes" (0,0 900x600)',
  truncated: false,
  window: {
    ref: "window-1",
    windowId: "win_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    title: "Notes",
    frame: { x: 0, y: 0, width: 900, height: 600 },
    scale: 1,
  },
  windows: [],
  blockedBy: [],
  alone: false,
} as const;

/**
 * `Opensteer Computer Use` as desktop main meets it: an installed bundle whose
 * signature `codesign` reports, an executable that answers the peer check, and
 * the helper's Unix socket speaking the framed IPC protocol. Only the macOS
 * tools are stood in for; the client, its lock, its peer check and its framing
 * are the real ones.
 */
async function fakeHelper(
  home: string,
  options: {
    readonly installed?: boolean;
    readonly lockedUseVersion?: 1;
    readonly running?: boolean;
    readonly ownerViewVersion?: number;
    readonly teamId?: string | null;
  } = {},
) {
  const bundledAppPath = path.join(home, "bundle", computerUseHelperAppName);
  const installedAppPath = computerUseHelperAppPath(home);
  const apps = options.installed === false ? [bundledAppPath] : [bundledAppPath, installedAppPath];
  for (const app of apps) {
    await mkdir(path.join(app, "Contents", "MacOS"), { recursive: true });
    await writeFile(path.join(app, "Contents", "Info.plist"), "{}");
  }
  await mkdir(computerUseHelperRoot(home), { recursive: true });
  await chmod(computerUseHelperRoot(home), 0o700);
  // The bundled copy's `--verify-peer` is the one desktop main runs.
  for (const app of apps) {
    const executable = computerUseHelperExecutablePath(app);
    await writeFile(executable, "#!/bin/sh\nexit 0\n");
    await chmod(executable, 0o755);
  }
  const socketPath = computerUseHelperSocketPath(home);
  const state = {
    /** While set, a `session.open` is answered only once it settles. */
    openGate: null as Promise<void> | null,
    closeGate: null as Promise<void> | null,
    /** The helper refuses `session.close`. */
    closeFails: false,
    /**
     * How the helper takes `helper.exit`: it answers and quits, it stays for
     * another app, or it never answers.
     */
    exit: "exits" as "exits" | "stays" | "never answers",
    /** Holds process/socket teardown after an accepted exit response. */
    exitGate: null as Promise<void> | null,
    installFails: false,
    /** While set, reading a bundle's version — the start of installing — waits for it. */
    installGate: null as Promise<void> | null,
    /** While set, the helper has read `hello` but does not answer until it settles. */
    helloGate: null as Promise<void> | null,
    /** Makes a held or immediate `hello` answer with a helper failure. */
    helloFails: false,
    /** The hello outcomes the fake actually wrote after any gate settled. */
    helloSettlements: [] as ("failure" | "success")[],
    launchFails: false,
    lockedUseVersion: options.lockedUseVersion,
    permissions: {
      accessibility: "granted",
      screenRecording: "granted",
    } as ComputerUsePermissions,
    resolved: {
      allowed: true,
      identity: notesIdentity,
      path: "/System/Applications/Notes.app",
      reason: null,
      risk: "standard",
      running: false,
    } as ComputerUseResolvedApp,
  };
  const methods: string[] = [];
  const frames: { readonly method: string; readonly timeoutMs?: number }[] = [];
  const commands: string[] = [];
  const sockets = new Set<Socket>();
  const answer = (method: string, params: Record<string, unknown>): unknown => {
    switch (method) {
      case "hello":
        return {
          helperVersion: "1",
          ...(state.lockedUseVersion === undefined
            ? {}
            : {
                lockedUseVersion: state.lockedUseVersion,
                lockedUseConsole: { loginId: 502, userId: 501 },
              }),
          ...(options.ownerViewVersion === undefined
            ? {}
            : { ownerViewVersion: options.ownerViewVersion }),
          minProtocolVersion: computerUseHelperProtocolVersion,
          routes: { windowLocation: true, windowGroups: true },
          permissions: state.permissions,
          protocolVersion: computerUseHelperProtocolVersion,
        };
      case "view.open":
      case "view.renew":
        return {
          viewId: params.viewId,
          generation: params.generation,
          state: "ready",
          captureTargetId: "window-1",
        };
      case "view.close":
        return {
          viewId: params.viewId,
          generation: params.generation,
          state: "closed",
          captureTargetId: null,
        };
      case "permissions.get":
        return { permissions: state.permissions };
      case "app.resolve":
        return { app: state.resolved };
      case "apps.installed":
        return {
          apps: [
            {
              identity: notesIdentity,
              running: false,
              ...(params.icons ? { iconPng: notesIcon } : {}),
            },
          ],
          total: 1,
        };
      case "session.open":
        return { sessionId: params.sessionId };
      case "session.observe":
        return { observation };
      case "session.close":
        return {};
      default:
        throw new Error(`The fake helper has no ${method}`);
    }
  };
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    // A client that hangs up before its answer ends the connection, as it
    // would a real helper's; any other socket fault still fails the run.
    socket.on("error", (error) => {
      if (!clientHungUp(error)) throw error;
      socket.destroy();
    });
    const reader = computerUseFrameReader();
    socket.on("data", (chunk: Buffer) => {
      for (const frame of reader.push(chunk)) {
        const { id, method, params } = frame as {
          readonly id: number;
          readonly method: string;
          readonly params: Record<string, unknown>;
        };
        methods.push(method);
        frames.push(frame as { readonly method: string; readonly timeoutMs?: number });
        if (method === "hello" && (state.helloGate || state.helloFails)) {
          const held = state.helloGate;
          void (async () => {
            await held;
            if (state.helloFails) {
              state.helloSettlements.push("failure");
              writeToClient(socket, {
                error: { code: "failed", message: "qualification failed" },
                id,
              });
            } else {
              state.helloSettlements.push("success");
              writeToClient(socket, { id, result: answer(method, params) });
            }
          })();
          continue;
        }
        if (method === "helper.exit") {
          if (state.exit === "never answers") continue;
          writeToClient(socket, { id, result: { exiting: state.exit === "exits" } });
          if (state.exit === "exits")
            void (async () => {
              await state.exitGate;
              await stop();
            })();
          continue;
        }
        if (method === "session.close" && state.closeFails) {
          writeToClient(socket, { error: { code: "failed", message: "stuck" }, id });
          continue;
        }
        const held =
          method === "session.open"
            ? state.openGate
            : method === "session.close"
              ? state.closeGate
              : null;
        if (held) {
          void held.then(() => writeToClient(socket, { id, result: answer(method, params) }));
          continue;
        }
        writeToClient(socket, { id, result: answer(method, params) });
      }
    });
  });
  const listen = async () =>
    new Promise<void>((resolvePromise) => server.listen(socketPath, resolvePromise));
  const stop = async () => {
    for (const socket of sockets) socket.destroy();
    if (server.listening) {
      await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
    }
  };
  const run: ComputerUseHelperProcess = async (file, arguments_) => {
    commands.push(file);
    if (file === "/usr/bin/plutil") {
      await state.installGate;
      if (state.installFails) throw new Error("plutil could not read the bundle");
      return JSON.stringify({ CFBundleVersion: "1" });
    }
    if (file === "/usr/bin/codesign") {
      if (arguments_[0] !== "-dv") return "";
      const target = arguments_.at(-1) ?? "";
      const identifier = target.includes("Opensteer Locked Use Installer.app")
        ? "com.opensteer.computer-use.locked-use-installer"
        : "com.opensteer.computer-use";
      return options.teamId
        ? `Identifier=${identifier}\nAuthority=Developer ID Application: Opensteer\nTeamIdentifier=${options.teamId}\nCDHash=abc123\n`
        : `Identifier=${identifier}\nSignature=adhoc\nCDHash=abc123\n`;
    }
    if (file === "/usr/bin/open") {
      if (state.launchFails) throw new Error("LSOpenURLsWithRole() failed");
      await listen();
      return "";
    }
    throw new Error(`unexpected command ${file}`);
  };
  if (options.running !== false) await listen();
  return {
    bundledAppPath,
    /** Every program desktop main ran for the helper, in order. */
    commands,
    /** Connections the helper holds open right now. */
    connections: () => sockets.size,
    /** Every method the helper was asked, in order. */
    methods,
    /** Every frame the helper read, with the time it said it had left. */
    frames,
    run,
    /** Emits one helper event to every connected client. */
    emit: (event: unknown) => {
      for (const socket of sockets) writeToClient(socket, event);
    },
    /** The helper quits and cannot be launched again until `start`. */
    offline: async () => {
      state.launchFails = true;
      await stop();
    },
    start: async () => {
      state.launchFails = false;
      if (!server.listening) await listen();
    },
    state,
    stop,
  };
}

/** A helper writes only to a client still connected to read it. */
function writeToClient(socket: Socket, frame: unknown): void {
  if (socket.writable) socket.write(encodeComputerUseFrame(frame));
}

/** The client closed its end, so the helper's write or read on it failed. */
function clientHungUp(error: Error): boolean {
  const code = nodeErrorCode(error);
  return code === "EPIPE" || code === "ECONNRESET";
}

/** Electron's window, as the panel drives it: destroying one emits `closed`. */

/** An IPC call from the panel's own page, which the bridge's sender check admits. */

/** An IPC call from a page of the app's own origin that is not the panel. */

const runnerFence = {
  auxiliaryStreamId: RunnerAuxiliaryStreamIdSchema.parse(
    "rax_00000000-0000-4000-8000-000000000001",
  ),
  bootId: RunnerBootIdSchema.parse("rbt_00000000-0000-4000-8000-000000000002"),
  connectionGeneration: 1,
  connectionId: RunnerConnectionIdSchema.parse("rcn_00000000-0000-4000-8000-000000000003"),
  connectionLeaseId: RunnerConnectionLeaseIdSchema.parse(
    "rls_00000000-0000-4000-8000-000000000004",
  ),
  module: "integrations" as const,
  runnerId: RunnerIdSchema.parse(runnerId),
};

/**
 * Desktop main as `main.ts` wires it — the service, a real helper client, the
 * approval service with an approval key, the real approval panel — and the
 * Runner process's integrations module on the other end of the slot's bridge,
 * whose Host stream the test plays. There is no Host session anywhere: the
 * Host reaches this Mac only through the Runner. The person is whoever calls
 * the panel's two bridge methods.
 */
const searchContactsContract = contractOf("apple-contacts", "search_contacts");

const allGranted: ComputerUseDataGrants = {
  automation: "granted",
  calendars: "granted",
  contacts: "granted",
  "full-disk-access": "granted",
  reminders: "granted",
};

/** The newest status the Runner reported for Contacts, or null before one. */
function contactsStatus(events: readonly IntegrationsModuleEvent[]) {
  return appStatus(events, "apple-contacts");
}

/** The newest status the Runner reported for one app, or null before one. */
function appStatus(events: readonly IntegrationsModuleEvent[], definitionId: string) {
  const statuses = events.filter(
    (event): event is Extract<IntegrationsModuleEvent, { type: "runner.integrations.status" }> =>
      event.type === "runner.integrations.status",
  );
  const entry = statuses.at(-1)?.apps.find((app) => app.definitionId === definitionId);
  return entry?.operations ?? null;
}

/**
 * Desktop main's service, a fake Opensteer Apple Data, and one Runner's integrations
 * module serving Contacts through them: every hop an app the helper serves
 * crosses, from the Host's invoke frame to the helper's socket and back.
 */
async function dataHarness(
  options: {
    readonly idleDisconnectMs?: number;
    readonly installed?: boolean;
    readonly running?: boolean;
    /** The computer use helper installed and shipped here; without it this Mac has none. */
    readonly computerUse?: ReturnType<typeof computerUseBundles>;
  } = {},
) {
  const home = await mkdtemp(path.join(process.platform === "darwin" ? "/tmp" : tmpdir(), "oscu-"));
  cleanups.push(async () => rm(home, { force: true, recursive: true }));
  await options.computerUse?.write(home);
  const helper = await fakeAppleDataHelper(home, options);
  cleanups.push(async () => helper.stop());
  const appleData = new AppleDataHelper({
    bundledAppPath: () => helper.bundledAppPath,
    development: true,
    enabled: true,
    homeDirectory: home,
    ...(options.idleDisconnectMs === undefined
      ? {}
      : { idleDisconnectMs: options.idleDisconnectMs }),
    run: helper.run,
  });
  cleanups.push(async () => appleData.stop());
  const computerUse = new ComputerUseService({
    appBundleId: "com.opensteer.desktop",
    appleData,
    appVersion: "0.0.0",
    // An app's data never needs the computer use helper, so this Mac has none.
    bundledHelperPath: () => (options.computerUse ? path.join(home, "shipped") : "/nowhere"),
    homeDirectory: home,
    platform: "darwin",
    run:
      options.computerUse?.run ??
      (async (file) => {
        throw new Error(`computer use ran ${file}`);
      }),
    teamId: null,
  });
  cleanups.push(async () => computerUse.stop());
  const bridge = await computerUse.startForSlot("dep_2f1a2b4c-5d6e-4f80-9a1b-2c3d4e5f6071");
  if (!bridge) throw new Error("The bridge did not start");
  const runnerComputerUse = new ComputerUseHandler({ bridge });
  const module = new ComputerAppModuleHandler({
    computerUse: runnerComputerUse,
    logger: { error: () => undefined, info: () => undefined },
    providers: Object.keys(computerUseDataApps).map((definitionId) =>
      createHelperAppProvider(definitionId as ComputerUseDataAppId, runnerComputerUse),
    ),
    statusIntervalMs: 3_600_000,
  });
  cleanups.push(async () => {
    module.detach();
    runnerComputerUse.close();
  });
  const hostStream: IntegrationsModuleEvent[] = [];
  module.attach({
    browserAttachPublicKeys: undefined,
    fence: runnerFence,
    send: async (payload: Buffer | string) => {
      hostStream.push(IntegrationsModuleEventSchema.parse(JSON.parse(payload.toString())));
    },
  } satisfies RunnerModuleStream);
  return {
    appleData,
    bridge: runnerComputerUse,
    computerUse,
    helper,
    home,
    hostStream,
    /** The Host's invoke of Contacts' one operation, with read access. */
    invoke: async (requestId: string, args: Readonly<Record<string, unknown>>) =>
      invokeApp(module, requestId, {
        access: "read",
        arguments: args,
        definitionId: "apple-contacts",
        operation: "search_contacts",
      }),
    /** The Host's invoke of any operation of any app the helper serves. */
    invokeApp: async (requestId: string, call: AppCall) => invokeApp(module, requestId, call),
  };
}

/**
 * An installed computer use helper of one protocol and the shipped one of this build's, as the
 * installer reads and replaces them; only the macOS tools are stood in for.
 */
function computerUseBundles(installedProtocol: number, options: { readonly inUse?: boolean } = {}) {
  const commands: string[] = [];
  const bundle = async (app: string, protocol: number) => {
    const plist = path.join(app, "Contents", "Info.plist");
    await mkdir(path.dirname(plist), { recursive: true });
    await writeFile(
      plist,
      JSON.stringify({ CFBundleVersion: "1", OpensteerProtocolVersion: protocol }),
    );
  };
  const installed = (home: string) =>
    (
      JSON.parse(
        readFileSync(path.join(computerUseHelperAppPath(home), "Contents", "Info.plist"), "utf8"),
      ) as { readonly OpensteerProtocolVersion: number }
    ).OpensteerProtocolVersion;
  const run: ComputerUseHelperProcess = async (file, arguments_) => {
    commands.push([path.basename(file), arguments_[0]].join(" "));
    if (file === "/usr/bin/plutil") return await readFile(arguments_.at(-1)!, "utf8");
    if (file === "/usr/bin/codesign")
      return arguments_[0] === "-dv"
        ? "Identifier=com.opensteer.computer-use\nSignature=adhoc\nCDHash=same\n"
        : "";
    if (file === "/usr/bin/ditto") {
      await cp(arguments_[1]!, arguments_[2]!, { recursive: true });
      return "";
    }
    if (arguments_[0] === "--prepare-replacement") {
      if (options.inUse) throw new Error("the canonical helper is still running");
      return "";
    }
    throw new Error(`unexpected command ${file}`);
  };
  return {
    commands,
    installed,
    run,
    write: async (home: string) => {
      await bundle(path.join(home, "shipped"), computerUseHelperProtocolVersion);
      await bundle(computerUseHelperAppPath(home), installedProtocol);
    },
  };
}

interface AppCall {
  readonly access: "read" | "read-write";
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly definitionId: ComputerUseDataAppId;
  readonly operation: string;
  readonly timeoutMs?: number;
}

/** The Host's invoke frame, carrying the contract it computes from the catalog. */
async function invokeApp(module: ComputerAppModuleHandler, requestId: string, call: AppCall) {
  await module.handleFrame(
    Buffer.from(
      JSON.stringify({
        ...runnerFence,
        access: call.access,
        arguments: call.arguments,
        contract: contractOf(call.definitionId, call.operation),
        definitionId: call.definitionId,
        operation: call.operation,
        requestId: RunnerAuxiliaryRequestIdSchema.parse(requestId),
        timeoutMs: call.timeoutMs ?? 30_000,
        type: "host.integrations.invoke",
      }),
    ),
    false,
  );
}

function contractOf(definitionId: string, name: string): string {
  const definition = deviceDefinitions.find(({ id }) => id === definitionId);
  const operation =
    definition && parseComputerAppConfig(definition).operations.find((op) => op.name === name);
  if (!operation) throw new Error(`The catalog must define ${definitionId}.${name}`);
  return computerAppOperationContract(operation);
}

async function stackHarness(options: { readonly helperInstallFails?: boolean } = {}) {
  // The helper's socket lives under this home, and a Unix socket path must
  // stay under about a hundred bytes, which the platform temp root can exceed.
  const home = await mkdtemp(path.join(process.platform === "darwin" ? "/tmp" : tmpdir(), "oscu-"));
  cleanups.push(async () => rm(home, { force: true, recursive: true }));
  const helper = await fakeHelper(home);
  cleanups.push(async () => helper.stop());
  helper.state.installFails = options.helperInstallFails ?? false;
  const log = vi.fn((_event: string, _fields?: Readonly<Record<string, string>>) => undefined);
  const computerUse = new ComputerUseService({
    appBundleId: "com.opensteer.desktop",
    appVersion: "0.0.0",
    bundledHelperPath: () => helper.bundledAppPath,
    homeDirectory: home,
    log,
    platform: "darwin",
    run: helper.run,
    teamId: null,
  });
  cleanups.push(async () => computerUse.stop());
  const homeConnection = deployment("Home", "https://home.opensteer.test");

  const homeId = homeConnection.authority.document.deploymentId;

  const bridge = await computerUse.startForSlot(homeId);
  if (!bridge) throw new Error("The bridge did not start");

  // The Runner process: its bridge client, its status provider and its
  // integrations module, attached to a stream whose frames the Host reads.
  const runnerComputerUse = new ComputerUseHandler({ bridge });
  const module = new ComputerAppModuleHandler({
    computerUse: runnerComputerUse,
    logger: { error: () => undefined, info: () => undefined },
    providers: [
      createMacosAppProvider({
        permissions: () => runnerComputerUse.permissions(),
      }),
    ],
    statusIntervalMs: 3_600_000,
  });
  cleanups.push(async () => {
    module.detach();
    runnerComputerUse.close();
  });
  const attach = (): IntegrationsModuleEvent[] => {
    const received: IntegrationsModuleEvent[] = [];
    module.attach({
      browserAttachPublicKeys: undefined,
      fence: runnerFence,
      send: async (payload: Buffer | string) => {
        received.push(IntegrationsModuleEventSchema.parse(JSON.parse(payload.toString())));
      },
    } satisfies RunnerModuleStream);
    return received;
  };
  let hostStream = attach();
  const hostFrame = async (frame: Readonly<Record<string, unknown>>) =>
    module.handleFrame(Buffer.from(JSON.stringify({ ...runnerFence, ...frame })), false);
  const send = async (requestId: string, fields: Readonly<Record<string, unknown>>) =>
    hostFrame({
      access: null,
      app: null,
      params: {},
      requestId: RunnerAuxiliaryRequestIdSchema.parse(requestId),
      runId: createId("run"),
      sessionId: ComputerUseSessionIdSchema.parse(`cus_${globalThis.crypto.randomUUID()}`),
      threadTitle: null,
      timeoutMs: 30_000,
      type: "host.integrations.computer-use",
      ...fields,
    });

  return {
    computerUse,
    /** The Runner's Host connection drops. */
    detach: () => module.detach(),
    helper,
    get hostStream() {
      return hostStream;
    },
    homeId,
    idle: async () => {
      for (let tick = 0; tick < 50; tick += 1) {
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 1));
      }
    },
    log,
    /** An agent's observe of Notes, as the Host sends it, under the key the Host chose. */
    observe: async (requestId: string, sessionId: string, runId?: string) =>
      send(requestId, {
        access: "read",
        app: notesIdentity,
        operation: "observe",
        params: { window: "window-1", includeScreenshot: true },
        sessionId,
        threadTitle: "Plan the offsite",
        ...(runId === undefined ? {} : { runId }),
      }),
    /** The Runner's Host connection comes back without advancing its readiness cache. */
    reattach: () => {
      module.detach();
      hostStream = attach();
    },
  };
}

/** The Runner's answer to one app invoke, as the Host reads it. */
function invokeResultOf(events: readonly IntegrationsModuleEvent[], requestId: string) {
  return events.find(
    (event): event is Extract<IntegrationsModuleEvent, { type: "runner.integrations.result" }> =>
      event.type === "runner.integrations.result" && event.requestId === requestId,
  );
}

function resultOf(events: readonly IntegrationsModuleEvent[], requestId: string) {
  for (const event of events) {
    if (event.type === "runner.integrations.computer-use-result" && event.requestId === requestId) {
      return event;
    }
  }
  return undefined;
}
