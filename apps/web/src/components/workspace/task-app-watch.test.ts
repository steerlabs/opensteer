import { describe, expect, it } from "vitest";
import { ThreadIdSchema, type WorkOwner } from "@opensteer/core";
import { computerAppIdentityKey } from "@opensteer/integration-core/computer-app";
import {
  computerUseSessionAppKey,
  computerUseSessionAppKeyMaxLength,
  type ComputerUseSessionSummary,
  type MachineSummary,
} from "@opensteer/protocol";
import { watchableSession } from "../computer-watch.js";
import { taskAppWatch } from "./task-app-watch.js";

/*
 * Watch on a task's app, on any desktop OS: a Windows or Linux session holds its apps in
 * `desktopApps` and names them by its bounded key, and Watch must find, pick and keep them
 * exactly as it does a Mac's, which reads byte for byte as before.
 */

const threadId = ThreadIdSchema.parse("thr_00000000-0000-4000-8000-0000000000a1");
const owner: WorkOwner = { kind: "task", threadId };
const notes = { bundleId: "com.apple.Notes", displayName: "Notes", teamId: null } as const;
const numbers = { bundleId: "com.apple.iWork.Numbers", displayName: "Numbers", teamId: null };
const paint = {
  platform: "windows",
  kind: "desktop",
  appUserModelId: null,
  packageFamily: null,
  executableIdentity: "c:\\windows\\system32\\mspaint.exe",
  publisherIdentity: "CN=Microsoft Corporation, O=Microsoft Corporation, C=US",
  displayName: "Paint",
} as const;
/** A Windows app whose stored key is longer than any session key the wire carries. */
const deepTool = {
  ...paint,
  executableIdentity: `c:\\tools\\${"nested\\".repeat(40)}tool.exe`,
  displayName: "Deep Tool",
} as const;
const textEditor = {
  platform: "linux",
  desktopId: "org.gnome.TextEditor.desktop",
  packageIdentity: "flatpak:org.gnome.TextEditor",
  executableIdentity: "/app/bin/gnome-text-editor",
  displayName: "Text Editor",
} as const;

function session(
  input: Partial<ComputerUseSessionSummary> & Pick<ComputerUseSessionSummary, "apps">,
): ComputerUseSessionSummary {
  return {
    actionCount: 1,
    actingAppKeys: [],
    display: false,
    openedAt: "2026-12-14T09:00:00.000Z",
    owner,
    runId: "run_00000000-0000-4000-8000-0000000000a2",
    sessionId: "cus_00000000-0000-4000-8000-0000000000a3",
    threadTitle: "Tidy the notes",
    ...input,
  } as ComputerUseSessionSummary;
}

function computer(sessions: readonly ComputerUseSessionSummary[]): MachineSummary {
  return {
    apps: null,
    id: "rnr_00000000-0000-4000-8000-0000000000a4",
    name: "Workstation",
    status: "online",
    computerUse: {
      appApproval: "ask",
      detail: null,
      displayStreamSupported: true,
      permissions: null,
      sessions: [...sessions],
      state: "ready",
    },
  } as unknown as MachineSummary;
}

const watchOf = (machine: MachineSummary) =>
  taskAppWatch({ hostConnected: true, machines: [machine], owner });

describe("a task's app Watch", () => {
  it("keeps a Mac session exactly as before: its apps, keys and the app it used last", () => {
    const mac = computer([
      session({ apps: [notes, numbers], actingAppKeys: [computerAppIdentityKey(notes)] }),
    ]);
    const watch = watchOf(mac)!;
    expect(watch.apps).toEqual([notes, numbers]);
    expect(watch.keys).toEqual(["com.apple.notes", "com.apple.iwork.numbers"]);
    expect(watch).toMatchObject({ lastUsed: "com.apple.notes", acting: true });
    // Without acting, the last app it took.
    const idle = watchOf(computer([session({ apps: [notes, numbers] })]))!;
    expect(idle).toMatchObject({ lastUsed: "com.apple.iwork.numbers", acting: false });
  });

  it("finds a Windows or Linux session's apps in desktopApps, by their bounded keys", () => {
    const deepKey = computerUseSessionAppKey(deepTool);
    expect(computerAppIdentityKey(deepTool).length).toBeGreaterThan(
      computerUseSessionAppKeyMaxLength,
    );
    expect(deepKey.length).toBeLessThanOrEqual(computerUseSessionAppKeyMaxLength);
    const windows = computer([
      session({ apps: [], desktopApps: [paint, deepTool], actingAppKeys: [deepKey] }),
    ]);
    const watch = watchOf(windows)!;
    expect(watch.apps).toEqual([paint, deepTool]);
    expect(watch.keys).toEqual([computerUseSessionAppKey(paint), deepKey]);
    expect(watch).toMatchObject({ lastUsed: deepKey, acting: true });

    const linux = watchOf(computer([session({ apps: [], desktopApps: [textEditor] })]))!;
    expect(linux).toMatchObject({
      apps: [textEditor],
      lastUsed: computerUseSessionAppKey(textEditor),
      acting: false,
    });
  });

  it("is nothing for a phone's whole display or a session holding no app", () => {
    expect(watchOf(computer([session({ apps: [], display: true })]))).toBeNull();
  });
});

describe("a Watch kept on one app", () => {
  it("keeps a Windows or Linux app by its bounded key, as it keeps a Mac app", () => {
    const portable = session({ apps: [], desktopApps: [paint, deepTool] });
    const machine = computer([portable]);
    const target = (appKey: string) => ({
      appKey,
      machineId: machine.id,
      sessionId: portable.sessionId,
    });
    expect(watchableSession([machine], target(computerUseSessionAppKey(deepTool)))?.session).toBe(
      portable,
    );
    expect(watchableSession([machine], target(computerUseSessionAppKey(paint)))?.session).toBe(
      portable,
    );
    // The unbounded stored key is never what a session names its app by.
    expect(watchableSession([machine], target(computerAppIdentityKey(deepTool)))).toBeNull();

    const mac = session({ apps: [notes] });
    const macMachine = computer([mac]);
    expect(
      watchableSession([macMachine], {
        appKey: "com.apple.notes",
        machineId: macMachine.id,
        sessionId: mac.sessionId,
      })?.session,
    ).toBe(mac);
  });
});
