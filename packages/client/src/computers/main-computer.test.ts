import {
  cantOpenText,
  CloudComputerViewSchema,
  type CloudComputerView,
  type LinuxWorkspace,
} from "@opensteer/control-plane-protocol";
import { MachineSummarySchema, type MachineSummary } from "@opensteer/protocol";
import type { MainComputerStatus } from "@opensteer/protocol/personal-sync";
import { describe, expect, it } from "vitest";
import type { HostSnapshot } from "../host/client.js";
import { mockMainComputerStatus } from "../mock/mock-host-client.js";
import {
  besideSwitch,
  cantOpenWords,
  cloudComputerStarting,
  mainComputerChangeCommand,
  mainComputerCopy,
  mainComputerNotice,
  mainComputerPaused,
  mainComputerStayedLine,
  mainComputerStopCommand,
  mainComputerStopLabel,
  mainComputerSwitch,
  moveHereProblemLine,
  runAgentsHere,
} from "./main-computer.js";

function machine(id: string, patch: Partial<MachineSummary> = {}): MachineSummary {
  return MachineSummarySchema.parse({
    id,
    kind: "computer",
    name: id,
    ownership: "mine",
    allowedModules: ["browser", "shell"],
    modules: {},
    access: null,
    detail: null,
    device: { form: "laptop", platform: "macos" },
    enrollmentId: null,
    expiresAt: null,
    lastSeenAt: "2026-12-07T11:00:00.000Z",
    revocable: true,
    status: "online",
    ...patch,
  });
}

const status = (scene: Parameters<typeof mockMainComputerStatus>[0]): MainComputerStatus =>
  mockMainComputerStatus(scene);

/** The row as a person reads it: what it says, and its buttons. */
const row = (now: MainComputerStatus | undefined) => {
  const view = mainComputerSwitch(now, "MacBook Pro");
  return (
    view && [
      view.name,
      view.line,
      ...(view.stops ? [mainComputerStopLabel(view.stops)] : []),
      ...(view.target ? ["Switch"] : []),
    ]
  );
};

describe("the computer Opensteer can switch to", () => {
  const startedAt = "2026-12-26T01:00:00.000Z";
  const waiting = (cloud: object): MainComputerStatus => ({
    ...status("ok"),
    waitingCloudComputer: { computerId: "cc_1", notNow: false, ...cloud },
  });

  it("is no row where there is none, or Opensteer is gone or paused", () => {
    for (const scene of ["ok", "paused", "moved"] as const) expect(row(status(scene))).toBeNull();
    expect(row(undefined)).toBeNull();
  });

  it("shows the Account's refusal before Switch, even with a cached offer", () => {
    const deploymentId = "dep_00000000-0000-4000-8000-000000000001";
    const id = "cc_00000000-0000-4000-8000-000000000002";
    const reason =
      "Bringing an Opensteer into the cloud isn't open yet. Taking yours home to your Mac is.";
    const account = {
      deploymentId,
      computers: [
        CloudComputerViewSchema.parse({
          id,
          adoptsDeploymentId: deploymentId,
          ownBrowser: true,
          status: "needs_attention",
          reason,
          egress: "assigned",
        }),
      ],
    };
    const cached = waiting({ computerId: id });
    for (const home of [status("ok"), cached])
      expect(mainComputerSwitch(home, "Mac", null, account)).toMatchObject({
        line: reason,
        blocked: true,
        target: null,
        stops: null,
      });
    expect(
      mainComputerSwitch(cached, "Mac", null, { ...account, deploymentId: "another" })?.target,
    ).toMatchObject({ computerId: id });
    expect(mainComputerSwitch(status("moving"), "Mac", null, account)?.cloud).toBe(false);
  });

  it("offers Switch from the first moment, whatever is there already", () => {
    expect(row(waiting({ copied: 0.46 }))).toEqual([
      "Cloud Computer",
      "Copying your files",
      "Stop copying",
      "Switch",
    ]);
    // All there, put off once, never begun or stopped: the same to a person.
    for (const cloud of [{ copied: 1 }, { copied: 1, notNow: true }, {}])
      expect(row(waiting(cloud))).toEqual(["Cloud Computer", null, "Switch"]);
  });

  it("has one row while it is switched to, unless its name says nothing", () => {
    const names = (scene: Parameters<typeof status>[0], rows: readonly string[]) =>
      besideSwitch(status(scene), rows, (name) => name);
    const to = "Alex's MacBook Pro";
    for (const scene of ["moving", "moving-copying", "moving-packing"] as const) {
      expect(names(scene, [to, "Studio"])).toEqual(["Studio"]);
      expect(names(scene, [to, to, "Studio"])).toEqual([to, to, "Studio"]);
    }
    for (const scene of ["ok", "cloud-copying", "moved"] as const)
      expect(names(scene, [to, "Cloud Computer"])).toEqual([to, "Cloud Computer"]);
  });

  it("can be stopped while the copy waits too, and says what for", () => {
    for (const [waitingFor, line] of [
      ["battery", "Paused on battery"],
      ["network", "Paused on this network"],
    ] as const)
      expect(row(waiting({ copied: 0.46, waitingFor }))).toEqual([
        "Cloud Computer",
        line,
        "Stop copying",
        "Switch",
      ]);
  });

  it("sends Switch for that computer, and a Stop that names what it ends", () => {
    const { stops, target } = mainComputerSwitch(
      { ...waiting({ copied: 0.46 }), startedAt },
      "MacBook Pro",
    )!;
    expect(mainComputerChangeCommand(target!)).toMatchObject({
      type: "mainComputer.change.start",
      target: { kind: "cloud-computer", computerId: "cc_1" },
    });
    expect(mainComputerChangeCommand(target!)).not.toHaveProperty("ifReady");
    expect(mainComputerStopCommand(stops!)).toMatchObject({
      type: "mainComputer.change.cancel",
      startedAt,
    });
    const pressed = (now: MainComputerStatus) => mainComputerSwitch(now, "MacBook Pro")!.stops!;
    expect(mainComputerStopCommand(pressed({ ...status("moving"), startedAt }))).toMatchObject({
      startedAt,
    });
    // An older Home names none, and would refuse a word it doesn't know.
    const { startedAt: _startedAt, ...older } = status("moving");
    expect(mainComputerStopCommand(pressed(older))).not.toHaveProperty("startedAt");
  });

  it("says when it switches once that is measured, and that it does only while agents rest", () => {
    const to = "Alex's MacBook Pro";
    expect(row(status("moving"))).toEqual([
      to,
      "Copying files · You can keep working",
      "Stop switch",
    ]);
    expect(row(status("moving-copying"))).toEqual([
      to,
      "Switches in about 20 minutes",
      "Stop switch",
    ]);
    for (const scene of ["moving-packing", "moving-waiting"] as const)
      expect(row(status(scene))).toEqual([to, "Switching · Agents paused", "Stop switch"]);
    expect(row(status("stopping"))).toEqual([to, "Stopping…"]);
    // Agents rest from the seal on, before anything is packed.
    expect(row({ ...status("moving"), state: "moving" })).toEqual([
      to,
      "Switching · Agents paused",
      "Stop switch",
    ]);
    // An earlier Home that copies nothing ahead, and no longer knows where to.
    expect(row({ ...status("ok"), state: "moving" })).toEqual([
      "Another computer",
      "Switching · Agents paused",
    ]);
  });

  it("says that the other Mac waits for its person, for as long as it does", () => {
    const at = (change: object): MainComputerStatus => ({
      ...status("moving-copying"),
      change: { step: "backing-up", fraction: 0, whileWorking: true, ...change },
    });
    expect(row(at({ waitsForTarget: true }))).toEqual([
      "Alex's MacBook Pro",
      "Check Opensteer on Alex's MacBook Pro",
      "Stop switch",
    ]);
    expect(row(at({}))![1]).toBe("Copying files · You can keep working");
  });

  it("says a time as people do", () => {
    const said = (minutesLeft: number) =>
      row({
        ...status("moving-copying"),
        change: { step: "backing-up", fraction: 0.4, whileWorking: true, minutesLeft },
      })![1];
    expect([1, 5, 60, 120].map(said)).toEqual([
      "Switches in about a minute",
      "Switches in about 5 minutes",
      "Switches in about an hour",
      "Switches in about 2 hours",
    ]);
  });

  it("says that it stayed, with a reason only where the person can do something", () => {
    expect(row(status("cloud-stayed"))).toEqual([
      "Cloud Computer",
      "Couldn’t switch. Free up space on MacBook Pro.",
      "Switch",
    ]);
    for (const reason of ["write-failed", "archive-refused"] as const)
      expect(
        mainComputerStayedLine(
          { ...status("ok"), stayed: { reason, at: "2026-12-26T01:00:00.000Z" } },
          "MacBook Pro",
        ),
      ).toBe("Couldn’t switch. Everything is still on MacBook Pro.");
    expect(
      mainComputerStayedLine(
        {
          ...status("ok"),
          stayed: {
            reason: "write-failed",
            at: "2026-12-26T01:00:00.000Z",
            cloudComputerIsOlder: true,
          },
        },
        "MacBook Pro",
      ),
    ).toBe(
      "Everything is still on MacBook Pro. Try switching again after your Cloud Computer updates automatically.",
    );
    expect(
      mainComputerStayedLine(
        {
          ...status("ok"),
          stayed: {
            reason: "write-failed",
            at: "2026-12-26T01:00:00.000Z",
            targetSilent: true,
          },
        },
        "MacBook Pro",
      ),
    ).toBe(
      "Couldn’t switch. The other computer stopped answering. Everything is still on MacBook Pro.",
    );
    expect(
      mainComputerStayedLine(
        {
          ...status("ok"),
          stayed: {
            reason: "write-failed",
            at: "2026-12-26T01:00:00.000Z",
            targetGone: true,
          },
        },
        "MacBook Pro",
      ),
    ).toBe(
      "Couldn’t switch. The other computer was signed out or removed. Everything is still on MacBook Pro. Sign in there and switch again.",
    );
    expect(
      mainComputerStayedLine(
        {
          ...status("ok"),
          stayed: {
            reason: "write-failed",
            at: "2026-12-26T01:00:00.000Z",
            sameName: ["plans/notes.md", "plans/{one}.md"],
          },
        },
        "MacBook Pro",
      ),
    ).toBe(
      "Couldn’t switch. “plans/notes.md” and “plans/{one}.md” have the same name on the other computer. Rename one of them in your agents’ folder, then switch again.",
    );
  });
});

describe("Opensteer resting, starting or paused", () => {
  const line = (patch: object, now?: number, options?: { readonly live?: boolean }) =>
    mainComputerNotice(
      {
        connection: "connected",
        network: "online",
        session: "authenticated",
        environments: [],
        identityConfig: { homeKind: "computer" },
        loadedResources: ["machine"],
        machines: [],
        mainComputer: status("ok"),
        ...patch,
      } as unknown as Parameters<typeof mainComputerNotice>[0],
      now,
      options,
    );

  const goesOn = "Agents are paused.";

  it("says one line while agents rest, and nothing before: everything still works then", () => {
    for (const scene of ["ok", "cloud-copying", "cloud-ready", "moving", "moving-copying"] as const)
      expect(line({ mainComputer: status(scene) })).toBeNull();
    expect(line({ mainComputer: undefined })).toBeNull();
    expect(line({ mainComputer: status("moving-packing") })).toEqual({
      title: "Switching to Alex's MacBook Pro.",
      detail: goesOn,
    });
    expect(
      line({ mainComputer: { ...status("moving-waiting"), target: { kind: "cloud-computer" } } }),
    ).toMatchObject({ title: "Switching to your Cloud Computer." });
  });

  it("says how long they pause, as the Home knows it by its size", () => {
    const detail = (scene: "moving-packing" | "moving-waiting", pause: "minute" | "minutes") =>
      line({ mainComputer: { ...status(scene), pause } })!.detail;
    expect(detail("moving-packing", "minute")).toBe("Agents pause for about a minute.");
    expect(detail("moving-waiting", "minutes")).toBe("Agents pause for a few minutes.");
  });

  const moving = {
    ...status("moving-waiting"),
    target: { kind: "cloud-computer" },
    startedAt: "2026-12-27T15:05:00.000Z",
    pausedForMs: 0,
    pause: "minute",
  };

  it("counts the pause from when agents stopped, excluding the time spent copying", () => {
    const after = (seconds: number, patch: object = {}) =>
      line(
        { mainComputer: { ...moving, ...patch }, mainComputerPauseStart: 100 },
        100 + seconds * 1000,
      );
    const estimate = "Agents pause for about a minute.";
    for (const seconds of [-1, 60, 89, 90]) expect(after(seconds)?.detail).toBe(estimate);
    for (const [seconds, minutes] of [
      [91, 2],
      [180, 3],
      [300, 5],
    ] as const) {
      expect(after(seconds)).toEqual({
        title: "Switching to your Cloud Computer.",
        detail: `Agents on the original computer have been paused for about ${minutes} minutes. This is taking longer than usual. The switch keeps your saved work. Choose “Stop switch” in Devices to resume there if your account confirms.`,
      });
    }
    expect(line({ mainComputer: { ...moving, pausedForMs: undefined } })?.detail).toBe(estimate);
    expect(after(300, { pause: "minutes" })?.detail).toContain("paused for about 5 minutes");
    expect(after(300, { change: null })?.detail).not.toContain("Stop switch");
    expect(after(300, { state: "ok", change: null })).toBeNull();
  });

  it("says stopping until the account confirms, however long the pause", () => {
    for (const pausedForMs of [0, 300_000]) {
      const mainComputer = { ...moving, pausedForMs, change: { step: "stopping" } };
      expect(line({ mainComputer })).toEqual({
        title: "Stopping…",
        detail: "Waiting for your account to confirm.",
      });
    }
  });

  it("waits for a live Home before saying how long the switch has taken or how to stop it", () => {
    for (const away of [
      { connection: "offline" },
      { connection: "connecting" },
      { network: "offline" },
      { session: "checking" },
    ])
      expect(line({ mainComputer: moving, mainComputerPauseStart: 0, ...away }, 300_000)).toEqual({
        title: "Computer switch",
        detail: "Can’t check the switch right now.",
      });
    expect(
      line({ mainComputer: moving, mainComputerPauseStart: 0 }, 300_000, { live: false }),
    ).toEqual({
      title: "Computer switch",
      detail: "Can’t check the switch right now.",
    });
  });

  it("goes on with one line until the Cloud Computer's own computer can work", () => {
    const starting = {
      title: "Starting your Cloud Computer.",
      detail: "Your agents begin as soon as it’s ready.",
    };
    const cloud = { identityConfig: { homeKind: "cloud-computer" } };
    expect(line(cloud)).toEqual(starting);
    const machines = [machine("own", { kind: "home" })];
    const environment = { managedWorkspace: true, filesArriving: true };
    expect(line({ ...cloud, machines, environments: [environment] })).toEqual(starting);
    expect(line({ ...cloud, machines, environments: [{ managedWorkspace: true }] })).toBeNull();
  });

  it("knows a Cloud Computer whose own computer hasn't come yet, and one that only sleeps", () => {
    const snapshot = (patch: object) =>
      ({
        identityConfig: { homeKind: "cloud-computer" },
        loadedResources: ["machine"],
        machines: [],
        mainComputer: status("ok"),
        ...patch,
      }) as unknown as Parameters<typeof cloudComputerStarting>[0];
    expect(cloudComputerStarting(snapshot({}))).toBe(true);
    // It came, whether it is awake now or not.
    const own = machine("own", { kind: "home", status: "offline" });
    expect(cloudComputerStarting(snapshot({ machines: [machine("mac"), own] }))).toBe(false);
    expect(cloudComputerStarting(snapshot({ machines: [machine("mac")] }))).toBe(true);
    // Not read yet, on the way elsewhere, or no Cloud Computer.
    expect(cloudComputerStarting(snapshot({ loadedResources: [] }))).toBe(false);
    expect(cloudComputerStarting(snapshot({ mainComputer: status("moving") }))).toBe(false);
    expect(cloudComputerStarting(snapshot({ mainComputer: status("moved") }))).toBe(false);
    expect(cloudComputerStarting(snapshot({ identityConfig: { homeKind: "server" } }))).toBe(false);
  });

  it("says how old a restored backup is, where the Home knows", () => {
    const restored = { ...status("paused"), restoreId: "2c602f91-4a2f-4f8f-b0f1-bf10bb0606cd" };
    expect(mainComputerPaused(restored)).toMatchObject({
      detail: expect.stringMatching(/^Resume starts queued tasks/u),
    });
    expect(
      mainComputerPaused({ ...restored, restoredFrom: "2026-12-24T12:52:45.000Z" }),
    ).toMatchObject({
      detail: expect.stringMatching(
        /^This backup is from about .*24.*:52.*\. Anything newer is missing\. Resume starts/u,
      ),
    });
  });

  it("asks to check the date and time when the account refused this computer's clock", () => {
    expect(mainComputerPaused({ ...status("paused"), clockWrong: true })).toMatchObject({
      detail:
        "Check this computer’s date and time. Opensteer isn’t starting tasks or automations until they’re right, then it continues by itself.",
    });
  });

  it("says a copy of this computer runs Opensteer now, and how to use this one again", () => {
    expect(mainComputerPaused({ ...status("paused"), startedElsewhere: true })).toMatchObject({
      title: "Opensteer is paused",
      detail:
        "Opensteer was started on a copy of this computer and runs there now, so it isn’t starting tasks or automations here. Restart Opensteer on this computer to use it here instead.",
    });
  });

  it("says it is paused, and offers no button", () => {
    expect(mainComputerPaused(status("paused"))).toEqual({
      title: "Opensteer is paused",
      detail:
        "It can’t reach your account right now, so it isn’t starting tasks or automations. It continues by itself when it can.",
    });
  });
});

describe("Run your agents here, on a computer's own page", () => {
  const studio = machine("dev_studio", { kind: "home", name: "Studio Mac" });
  const air = machine("dev_air", { name: "MacBook Air" });
  const page = (
    of: MachineSummary,
    scene: Parameters<typeof status>[0] | null = "ok",
    homeKind: "mac" | "cloud-computer" = "mac",
    cloud: CloudComputerView | null = null,
  ) =>
    runAgentsHere(
      {
        identityConfig: { homeKind } as HostSnapshot["identityConfig"],
        loadedResources: ["identity", "machine"],
        machines: [studio, of],
        mainComputer: scene ? status(scene) : undefined,
      },
      of.id,
      cloud,
    );

  /** As the Account sends it while Opensteer runs there. */
  const cloud = (fields: object) =>
    CloudComputerViewSchema.parse({
      id: "cc_00000000-0000-4000-8000-000000000002",
      status: "ready",
      egress: "assigned",
      address: "https://ada.home.test",
      ...fields,
    });

  it("offers Switch on every computer, and asks nothing where nothing ends", () => {
    for (const platform of ["macos", "windows", "linux"] as const)
      expect(page({ ...air, device: { form: "laptop", platform } })).toEqual({
        line: null,
        question: null,
        target: { kind: "device", deviceId: air.id },
      });
  });

  it("only offers to leave a Cloud Computer when a Mac is registered, even offline", () => {
    const pc = machine("dev_pc", { device: { form: "desktop", platform: "windows" } });
    const home = {
      identityConfig: { homeKind: "cloud-computer" } as HostSnapshot["identityConfig"],
      loadedResources: ["identity", "machine"] as const,
      machines: [studio, pc],
      mainComputer: status("ok"),
    };
    for (const other of [
      machine("pending", { status: "pending" }),
      machine("service", { ownership: "deployment" }),
      machine("server", { kind: "server" }),
      machine("unknown", { device: null }),
      machine("legacy", { kind: undefined }),
      machine("linux", { device: { form: "desktop", platform: "linux" } }),
    ]) {
      expect(runAgentsHere({ ...home, machines: [...home.machines, other] }, pc.id)).toBeNull();
    }
    const guest = { kind: "main", guestComputer: true } as HostSnapshot["environments"][number];
    const withMac = {
      ...home,
      environments: [guest],
      machines: [...home.machines, { ...air, status: "offline" as const }],
    };
    expect(runAgentsHere(withMac, air.id)?.line).toBe("Wake it and open Opensteer to switch");
    expect(runAgentsHere(withMac, pc.id)?.target.deviceId).toBe(pc.id);
    const legacy = machine("old", {
      kind: undefined,
      device: { form: "laptop", platform: "macos", app: "opensteer" },
    });
    expect(runAgentsHere({ ...home, machines: [pc, legacy] }, pc.id)?.target.deviceId).toBe(pc.id);
    expect(runAgentsHere(home, pc.id)).toBeNull();
  });

  it("keeps offers on a server and an older Home even with a guest marker", () => {
    const pc = machine("dev_pc", { device: { form: "desktop", platform: "windows" } });
    const guest = { kind: "main", guestComputer: true } as HostSnapshot["environments"][number];
    for (const identityConfig of [{ homeKind: "server" }, {}]) {
      const home = {
        identityConfig: identityConfig as HostSnapshot["identityConfig"],
        loadedResources: ["identity", "machine"] as const,
        machines: [pc],
        mainComputer: status("ok"),
        environments: [guest],
      };
      expect(runAgentsHere(home, pc.id)?.target.deviceId).toBe(pc.id);
    }
  });

  it("says what to do on one that can't be switched to yet", () => {
    const line = (patch: Partial<MachineSummary>) => page({ ...air, ...patch })!.line;
    const asleepSince = "2026-12-07T10:00:00.000Z";
    expect(line({ status: "offline", asleepSince })).toBe("Wake it to switch");
    expect(line({ status: "offline" })).toBe("Wake it and open Opensteer to switch");
    expect(line({ status: "needs-update" })).toBe("Update Opensteer on it to switch");
  });

  it("asks once, when a subscription ends and files go", () => {
    expect(page(air, "ok", "cloud-computer", cloud({}))!.question).toEqual({
      title: "Switch to MacBook Air?",
      detail:
        "Your task history moves to MacBook Air. Your Cloud Computer turns off. Its subscription ends, and unused time isn’t refunded. Its browser with your sign-ins, and files outside your agents’ folder, stay there. You can’t use them until you come back to it: restart the subscription within 30 days. After that, they can be deleted.",
    });
    // How long agents pause, where the Home says it.
    const { detail } = runAgentsHere(
      {
        identityConfig: { homeKind: "cloud-computer" } as HostSnapshot["identityConfig"],
        loadedResources: ["identity", "machine"],
        machines: [air],
        mainComputer: { ...status("ok"), pause: "minutes" },
      },
      air.id,
    )!.question!;
    expect(detail).toContain("We couldn’t check billing.");
    expect(detail).toContain("you may not be able to come back to it");
    expect(detail).not.toMatch(/subscription|refund|nothing to pay/iu);
    expect(detail).toMatch(
      /^Your task history moves to MacBook Air\. Your agents pause for a few minutes\. Your Cloud Computer turns off\./u,
    );
    // One that Opensteer gave has no subscription.
    expect(page(air, "ok", "cloud-computer", cloud({ given: true }))!.question!.detail).toBe(
      "Your task history moves to MacBook Air. Your Cloud Computer turns off. Its browser with your sign-ins, and files outside your agents’ folder, stay there. Write to us at tim@opensteer.com before you switch: at the moment you may not be able to come back to it. What stays there can be deleted after 30 days.",
    );
  });

  it("says before a switch that sites need signing in again, where a computer has its own browser", () => {
    const own = machine("dev_browser", { allowedModules: ["browser"], name: "Cloud Browser" });
    const leaving = (machines: MachineSummary[], given = false) =>
      runAgentsHere(
        {
          identityConfig: { homeKind: "cloud-computer" } as HostSnapshot["identityConfig"],
          loadedResources: ["identity", "machine"],
          machines,
          mainComputer: status("ok"),
        },
        air.id,
        cloud(given ? { given: true } : {}),
      )!.question!.detail;
    const gift = leaving([air, own], true);
    expect(gift).toContain("You sign in again on the new one.");
    expect(gift).toContain("Write to us at tim@opensteer.com before you switch");
    expect(gift).toContain("What stays there can be deleted after 30 days.");
    expect(gift).not.toMatch(/resume it|subscription|refund/iu);
    expect(leaving([air, own])).toBe(
      "Your task history moves to MacBook Air. Your Cloud Computer turns off. Its subscription ends, and unused time isn’t refunded. Sites you signed in to in its browser stay behind. You sign in again on the new one. Files outside your agents’ folder stay there. You can’t use them until you come back to it: restart the subscription within 30 days. After that, they can be deleted.",
    );
    expect(leaving([air])).toContain("Its browser with your sign-ins, and files");

    // And to one: only for the computer that waits, and only while Switch can be pressed.
    const id = "cc_00000000-0000-4000-8000-000000000002";
    const waits: MainComputerStatus = {
      ...status("ok"),
      waitingCloudComputer: { computerId: id, notNow: false },
    };
    const line = (fields: object, now = waits, machines: MachineSummary[] = [air]) =>
      mainComputerSwitch(now, "MacBook Pro", null, { computers: [cloud(fields)], machines })!.line;
    expect(line({ ownBrowser: true })).toBe(
      "Sites you signed in to in the browser on MacBook Pro stay behind. You sign in again on the new one.",
    );
    expect(line({})).toBeNull();
    expect(line({ ownBrowser: true, id: "cc_00000000-0000-4000-8000-000000000003" })).toBeNull();
    // And from one, whatever browser the other has.
    expect(line({}, waits, [air, own])).toContain("You sign in again on the new one.");
    expect(line({ ownBrowser: true }, status("moving"))).toBe(
      "Copying files · You can keep working",
    );
  });

  it("says which programs end with the Cloud Computer, and only where there can be any", () => {
    const linux = (patch: Partial<LinuxWorkspace>, personalLinux?: true) => {
      const workspace = {
        revision: 1,
        state: "running",
        alwaysOn: false,
        keys: [],
        activeWorkers: 0,
        workerLimit: 0,
        ...patch,
      };
      const left = cloud({ workspace, ...(personalLinux ? { personalLinux } : {}) });
      const { detail } = page(air, "ok", "cloud-computer", left)!.question!;
      return /Your Cloud Computer turns off[^.]*\./u.exec(detail)![0];
    };
    // Never started, turned off by hand, or nobody knows.
    for (const state of ["available", "stopped", "failed"] as const)
      expect(linux({ state }), state).toBe("Your Cloud Computer turns off.");
    const ends = "Your Cloud Computer turns off, and programs still running on it end.";
    expect(linux({})).toBe(ends);
    // Asleep, what was open is only frozen.
    expect(linux({ state: "stopped", autoWake: true })).toBe(ends);
    expect(linux({ alwaysOn: true, activeWorkers: 1 })).toBe(
      "Your Cloud Computer turns off, even with Keep Linux running on, and programs still running on it and on 1 extra computer end.",
    );
    // The setting by the name it has there.
    expect(linux({ alwaysOn: true, activeWorkers: 2 }, true)).toBe(
      "Your Cloud Computer turns off, even with Keep computer running on, and programs still running on it and on 2 extra computers end.",
    );
  });

  it("is nothing on a phone, on the computer they run on, or while a switch goes on", () => {
    expect(page({ ...air, device: { form: "phone", platform: "android" } })).toBeNull();
    expect(page(studio)).toBeNull();
    for (const scene of [null, "moving", "moving-packing", "stopping", "paused", "moved"] as const)
      expect(page(air, scene)).toBeNull();
  });

  it("sends that computer unchanged with a fresh key", () => {
    for (const target of [
      { kind: "device", deviceId: "dev_00000000-0000-4000-8000-000000000001" },
      { kind: "cloud-computer", computerId: "cc_00000000-0000-4000-8000-000000000002" },
    ] as const) {
      const command = mainComputerChangeCommand(target);
      expect(command).toMatchObject({ type: "mainComputer.change.start", target });
      expect(command.idempotencyKey).not.toBe(mainComputerChangeCommand(target).idempotencyKey);
    }
  });
});

describe("the words people see", () => {
  it("name the folder in Export, the exclusions and the privacy warning before deletion", () => {
    const detail =
      "Download your tasks and your Agent home folder. Files you keep outside that folder and unsent drafts aren’t included. Save those files separately and copy drafts from each device. Keep the download private. Don’t share it.";
    // A signed-in Mac can have no Cloud Computer. Its own files stay put.
    for (const words of [
      mainComputerCopy["export.detail"],
      mainComputerCopy["deletion.exportFirst"],
    ]) {
      expect(words).not.toMatch(/Ubuntu|to another computer/iu);
    }
    expect(mainComputerCopy["export.detail"]).toBe(detail);
    expect(mainComputerCopy["deletion.exportFirst"]).toBe(
      "Export doesn’t include files you keep outside Agent home or unsent drafts. Keep the download private. Don’t share it. Deleting can’t be undone.",
    );
  });

  it("avoid internal terms and never shout", () => {
    const banned =
      /\b(link|remote access|private network|place|pair|home|server|terminal|recovery key|epoch|lease|transfer|archive|deployment|seal)\b/iu;
    for (const [id, words] of Object.entries(mainComputerCopy)) {
      // Agent home is the folder the person sees in Files.
      const copy =
        id === "export.detail" || id === "deletion.exportFirst"
          ? words.replace("Agent home", "")
          : words;
      expect(copy, id).not.toMatch(banned);
      expect(words, id).not.toContain("!");
    }
  });

  it("offer no backup and no restore: Export is the copy a person keeps", () => {
    for (const [id, words] of Object.entries(mainComputerCopy)) {
      expect(words, id).not.toMatch(/back(ed|ing)? ?up|restor/iu);
      expect(id).not.toMatch(/^(backup|restore)\./u);
    }
    expect(mainComputerCopy["export.title"]).toBe("Export");
  });
});

describe("what a switch to this computer waits for", () => {
  it("says each reason apart, with what to do next", () => {
    const line = (problem: Parameters<typeof moveHereProblemLine>[0]["problem"], needed?: number) =>
      moveHereProblemLine({ problem, neededBytes: needed });
    expect(line(null)).toBeNull();
    expect(line("sign-in")).toBe("Sign in to Opensteer to finish switching");
    expect(line("download")).toBe(
      "Your files didn’t arrive intact, even after copying them again.",
    );
    expect(line("space", 2_400_000_000)).toBe(
      "This computer needs at least 2.4 GB free to finish. Free up space and this continues by itself.",
    );
    expect(line("space", 350_200_000)).toContain("at least 351 MB free");
    expect(line("space")).toBe(
      "This computer is out of space. Free up space and this continues by itself.",
    );
    expect(line("start")).toMatch(/^Opensteer can’t be set up on this computer yet, and keeps/u);
    expect(line("account")).toMatch(/^Can’t reach the computer Opensteer switches from, or your/u);
    expect(line("update")).toMatch(/^Update Opensteer on this computer to finish\./u);
  });
});

describe("Why the account's Opensteer can't open", () => {
  it("never calls a Cloud Computer or a server asleep", () => {
    expect(cantOpenWords(null, { cantOpen: "not-responding", kind: "cloud" }).title).toBe(
      "Your Cloud Computer isn’t responding",
    );
    expect(cantOpenWords("Studio", { cantOpen: "unreachable", kind: "server" }).title).toBe(
      "Can’t reach Studio",
    );
    expect(cantOpenWords(null, { cantOpen: "cloud-stopped", kind: "cloud" })).toMatchObject({
      title: "Your Cloud Computer is stopped",
      waiting: "Sends when your Cloud Computer is on again",
    });
  });

  it("tells a computer nothing can reach to open Opensteer on it, not to wake it", () => {
    const words = cantOpenWords("Studio", { cantOpen: "unreachable", kind: "computer" });
    expect(words).toMatchObject({
      title: "Studio can’t be reached",
      detail: "Open Opensteer on it and sign in with this same account.",
      waiting: "Sends when Studio can be reached",
    });
    expect(JSON.stringify(words)).not.toMatch(/asleep|wake/i);
    expect(cantOpenWords(null, { cantOpen: "unreachable", kind: "computer" }).title).toBe(
      "Your computer can’t be reached",
    );
  });

  it("settles on a reason when the list didn't give one, by what it runs on", () => {
    const reason = (known: Parameters<typeof cantOpenWords>[1]) =>
      cantOpenWords("Studio", known).cantOpen;
    expect(reason({ kind: "cloud" })).toBe("not-responding");
    expect(reason({ kind: "server" })).toBe("unreachable");
    expect(reason({ kind: "computer" })).toBe("asleep");
    expect(reason({ cantOpen: null, kind: "computer" })).toBe("asleep");
    // The list's reason wins over a guess, and Opensteer signed out there wins over both.
    expect(reason({ cantOpen: "cloud-stopped", kind: "cloud" })).toBe("cloud-stopped");
    expect(reason({ cantOpen: "asleep", kind: "computer", signedOut: true })).toBe("paused");
  });

  it("includes the local reset when opening a stopped Cloud Computer", () => {
    const words = cantOpenWords(null, {
      cantOpen: "cloud-stopped",
      cloudReason: "This computer rests until 2027-01-08 00:00 UTC.",
      kind: "cloud",
    });
    expect(words.detail).toContain("your time (2027-01-08 00:00 UTC).");
  });

  it("says a stopped Cloud Computer's own reason, and where to get help when one doesn't answer", () => {
    expect(
      cantOpenWords(null, {
        cantOpen: "cloud-stopped",
        cloudReason: "The last payment didn’t go through.",
        kind: "cloud",
      }).detail,
    ).toBe("The last payment didn’t go through.");
    expect(cantOpenWords(null, { cantOpen: "cloud-stopped", kind: "cloud" }).detail).toBe(
      "Its page in your account says why, and how to start it again.",
    );
    expect(cantOpenWords(null, { kind: "cloud" }).help.tips).toContain(
      "If this keeps happening, contact support from opensteer.com/help.",
    );
  });

  it("says what the website says, naming the computer as this app safely can", () => {
    const words = cantOpenWords("A name much too long to say", { kind: "server" });
    expect(words).toEqual({
      ...cantOpenText("unreachable", "server", {
        name: { start: "Your computer", within: "your computer" },
      }),
      cantOpen: "unreachable",
    });
  });

  it("keeps the asleep and paused words for a person's computer", () => {
    expect(cantOpenWords("Studio", { cantOpen: "asleep", kind: "computer" }).title).toBe(
      "Studio is asleep",
    );
    expect(cantOpenWords("Studio", { cantOpen: "paused", kind: "computer" }).title).toBe(
      "Opensteer is paused on Studio",
    );
  });
});
