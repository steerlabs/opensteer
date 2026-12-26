import {
  cantOpenText,
  CloudComputerIdSchema,
  type CloudComputerView,
} from "@opensteer/control-plane-protocol";
import { MachineSummarySchema, type MachineSummary } from "@opensteer/protocol";
import type { MainComputerStatus } from "@opensteer/protocol/personal-sync";
import { describe, expect, it } from "vitest";
import { mockMainComputerStatus } from "../mock/mock-host-client.js";
import {
  besideSwitch,
  cantOpenWords,
  cloudComputerStarting,
  mainComputerChangeConsequences,
  mainComputerChoices,
  mainComputerChangeCommand,
  mainComputerCopy,
  mainComputerNotice,
  mainComputerPaused,
  mainComputerStayedLine,
  mainComputerStopCommand,
  mainComputerSwitch,
  moveHereProblemLine,
} from "./main-computer.js";

const deploymentId = "dep_00000000-0000-4000-8000-000000000001";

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
      ...(view.stops ? ["Stop"] : []),
      ...(view.target ? ["Switch"] : []),
    ]
  );
};

describe("the computer Opensteer can switch to", () => {
  const waiting = (cloud: object): MainComputerStatus => ({
    ...status("ok"),
    waitingCloudComputer: { computerId: "cc_1", notNow: false, ...cloud },
  });

  it("is no row where there is none, or Opensteer is gone or paused", () => {
    for (const scene of ["ok", "paused", "moved"] as const) expect(row(status(scene))).toBeNull();
    expect(row(undefined)).toBeNull();
  });

  it("offers Switch from the first moment, whatever is there already", () => {
    expect(row(waiting({ copied: 0.46 }))).toEqual([
      "Cloud Computer",
      "Copying your files",
      "Stop",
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
        "Stop",
        "Switch",
      ]);
  });

  it("sends Switch for that computer, and a Stop that ends only the copy going ahead", () => {
    const { stops, target } = mainComputerSwitch(waiting({ copied: 0.46 }), "MacBook Pro")!;
    expect(mainComputerChangeCommand(target!)).toMatchObject({
      type: "mainComputer.change.start",
      target: { kind: "cloud-computer", computerId: "cc_1" },
    });
    expect(mainComputerChangeCommand(target!)).not.toHaveProperty("ifReady");
    expect(mainComputerStopCommand(stops!)).toMatchObject({
      type: "mainComputer.change.cancel",
      copyTo: "cc_1",
    });
    const pressed = mainComputerSwitch(status("moving"), "MacBook Pro")!.stops!;
    expect(mainComputerStopCommand(pressed)).not.toHaveProperty("copyTo");
  });

  it("says when it switches once that is measured, and that it does only while agents rest", () => {
    const to = "Alex's MacBook Pro";
    expect(row(status("moving"))).toEqual([to, "Switches when your files are there", "Stop"]);
    expect(row(status("moving-copying"))).toEqual([to, "Switches in about 20 minutes", "Stop"]);
    for (const scene of ["moving-packing", "moving-waiting"] as const)
      expect(row(status(scene))).toEqual([to, "Switching now", "Stop"]);
    expect(row(status("stopping"))).toEqual([to, "Stopping…"]);
    // Agents rest from the seal on, before anything is packed.
    expect(row({ ...status("moving"), state: "moving" })).toEqual([to, "Switching now", "Stop"]);
    // An earlier Home that copies nothing ahead, and no longer knows where to.
    expect(row({ ...status("ok"), state: "moving" })).toEqual([
      "Another computer",
      "Switching now",
    ]);
  });

  it("says that the other Mac waits for its person, for as long as it does", () => {
    const at = (change: object): MainComputerStatus => ({
      ...status("moving-copying"),
      change: { step: "backing-up", fraction: 0, whileWorking: true, ...change },
    });
    expect(row(at({ waitsForTarget: true }))).toEqual([
      "Alex's MacBook Pro",
      "Sign in on Alex's MacBook Pro to go on",
      "Stop",
    ]);
    expect(row(at({}))![1]).toBe("Switches when your files are there");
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
      "Couldn’t switch. MacBook Pro is out of space.",
      "Switch",
    ]);
    for (const reason of ["write-failed", "archive-refused"] as const)
      expect(
        mainComputerStayedLine(
          { ...status("ok"), stayed: { reason, at: "2026-12-26T01:00:00.000Z" } },
          "MacBook Pro",
        ),
      ).toBe("Couldn’t switch. Try again.");
  });
});

describe("Opensteer resting, starting or paused", () => {
  const line = (patch: object) =>
    mainComputerNotice({
      environments: [],
      identityConfig: { homeKind: "computer" },
      loadedResources: ["machine"],
      machines: [],
      mainComputer: status("ok"),
      ...patch,
    } as unknown as Parameters<typeof mainComputerNotice>[0]);

  const goesOn = "Your agents go on in a moment.";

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

  it("goes on with one line until the Cloud Computer's own computer can work", () => {
    const starting = { title: "Starting your Cloud Computer.", detail: goesOn };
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

describe("Change main computer", () => {
  const studio = machine("dev_studio", { kind: "home", name: "Studio Mac" });
  const air = machine("dev_air", { name: "MacBook Air" });
  const asleep = machine("dev_mini", {
    name: "Mac mini",
    status: "offline",
    asleepSince: "2026-12-07T10:00:00.000Z",
  });
  const phone = machine("dev_phone", {
    kind: "agent-phone",
    name: "Pixel",
    device: { form: "phone", platform: "android" },
  });
  const linux = machine("dev_linux", {
    name: "Build box",
    device: { form: "desktop", platform: "linux" },
  });
  const windows = machine("dev_windows", {
    name: "Gaming PC",
    device: { form: "desktop", platform: "windows" },
  });
  const choices = (cloudComputers: readonly CloudComputerView[] | null = null) =>
    mainComputerChoices({
      machines: [studio, air, asleep, phone, linux, windows],
      mainMachineId: studio.id,
      onCloudComputer: false,
      cloudComputers,
      deploymentId,
    });

  it("uses the Home's target list and reason even when a local device row looks online", () => {
    const list = mainComputerChoices({
      machines: [air, linux],
      devices: [{ deviceId: air.id, state: "update" }],
      mainMachineId: null,
      onCloudComputer: true,
      cloudComputers: null,
      deploymentId,
    });
    expect(list).toMatchObject([
      { key: air.id, available: false, detail: "Update Opensteer on it to choose it." },
    ]);
  });

  it("both apps send the selected Home target unchanged with a fresh key", () => {
    for (const target of [
      { kind: "device", deviceId: "dev_00000000-0000-4000-8000-000000000001" },
      { kind: "cloud-computer", computerId: "cc_00000000-0000-4000-8000-000000000002" },
    ] as const) {
      const command = mainComputerChangeCommand(target);
      expect(command).toMatchObject({ type: "mainComputer.change.start", target });
      expect(command.idempotencyKey).not.toBe(mainComputerChangeCommand(target).idempotencyKey);
    }
  });

  it("lists the other computers, an asleep one shown but not choosable, and never a phone", () => {
    const list = choices();
    expect(list.map(({ title, available }) => [title, available])).toEqual([
      ["Build box", true],
      ["Gaming PC", true],
      ["MacBook Air", true],
      ["Mac mini", false],
      ["Get a Cloud Computer", true],
    ]);
    expect(list.map(({ detail }) => detail).slice(0, 4)).toEqual([
      "Linux · Awake",
      "Windows · Awake",
      "Mac · Awake",
      "Asleep. Wake it to choose it.",
    ]);
    expect(list[1]!.target).toEqual({ kind: "device", deviceId: "dev_windows" });
    // The Account records any computer the app runs on as a `mac` main computer.
    expect(list[0]!.kind).toBe("mac");
  });

  it("always ends with a Cloud Computer: the one waiting for Opensteer, else Get one", () => {
    expect(choices().at(-1)).toMatchObject({
      kind: "get-cloud-computer",
      detail: "Always on, even when your computer sleeps",
      target: null,
    });
    const waiting = {
      id: CloudComputerIdSchema.parse("cc_00000000-0000-4000-8000-000000000002"),
      status: "waiting-for-opensteer",
      adoptsDeploymentId: deploymentId,
    } as unknown as CloudComputerView;
    expect(choices([waiting]).at(-1)).toMatchObject({
      kind: "cloud-computer",
      title: "Cloud Computer",
      available: true,
      target: { kind: "cloud-computer", computerId: waiting.id },
    });
  });

  it("says what happens in four lines", () => {
    expect(
      mainComputerChangeConsequences({
        from: "Studio Mac",
        fromCloudComputer: false,
        to: "MacBook Air",
        work: {
          tasks: 12,
          automations: 1,
          staying: { tasks: 2, automations: 0, folders: ["/Users/sam/code", "/Users/sam/site"] },
        },
      }),
    ).toEqual([
      "Your files go first, while you work. Then agents pause until Opensteer has moved, and go on there. Keep both computers on until it’s done.",
      "Moving along: 12 tasks and 1 automation. Each task goes on with its messages so far.",
      "Staying on Studio Mac: 2 tasks, for the files in /Users/sam/code and /Users/sam/site there.",
      "Studio Mac becomes one of your devices and keeps its own saved passwords and cards.",
      "AI sign-ins stay on each computer, so you may be asked to sign in to Claude, ChatGPT or Gemini again on MacBook Air.",
    ]);
  });

  it("says what is true of any move until it is counted, and nothing of what there is none of", () => {
    const lines = (work: Parameters<typeof mainComputerChangeConsequences>[0]["work"]) =>
      mainComputerChangeConsequences({ from: "Old", fromCloudComputer: false, to: "New", work });
    expect(lines(null).slice(1, 3)).toEqual([
      "Your tasks and automations move along and go on with their messages so far.",
      "Those that work in a folder of their own on Old stay there.",
    ]);
    const none = { tasks: 0, automations: 0 };
    expect(lines({ ...none, staying: { ...none, folders: [] } })).toHaveLength(3);
  });
});

describe("the words people see", () => {
  it("never say link, remote access, Home, server, Terminal, transfer or archive, and never shout", () => {
    const banned =
      /\b(link|remote access|private network|place|pair|home|server|terminal|recovery key|epoch|lease|transfer|archive|deployment|seal)\b/iu;
    for (const [id, words] of Object.entries(mainComputerCopy)) {
      expect(words, id).not.toMatch(banned);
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

describe("Opensteer held while moving onto this computer", () => {
  it("says each reason apart, with what to do next", () => {
    expect(moveHereProblemLine("download")).toBe(
      "Opensteer didn’t arrive intact, even after downloading it again. Try again, or cancel and it stays where it is.",
    );
    expect(moveHereProblemLine("space", 2_400_000_000)).toBe(
      "This computer needs at least 2.4 GB free to finish. Free up space and this continues by itself.",
    );
    expect(moveHereProblemLine("space", 350_200_000)).toContain("at least 351 MB free");
    expect(moveHereProblemLine("space", null)).toBe(
      "This computer is out of space. Free up space and this continues by itself.",
    );
    expect(moveHereProblemLine("start")).toBe(
      "Opensteer can’t be set up on this computer yet, and keeps trying. If its folder is on another disk, connect that disk. If this doesn’t clear up, restart this computer.",
    );
    expect(moveHereProblemLine("account")).toBe(
      "Can’t reach the computer Opensteer is moving from, or your account. Keep that computer on and awake. Opensteer keeps trying.",
    );
  });
});

describe("what happens to the computer Opensteer leaves", () => {
  it("says how long a Cloud Computer is kept once Opensteer leaves it", () => {
    expect(
      mainComputerChangeConsequences({
        from: "Cloud Computer",
        fromCloudComputer: true,
        to: "Studio Mac",
        work: null,
      })[3],
    ).toBe(
      "Your Cloud Computer is turned off and its subscription ends. Its browser, its Linux workspace and its files are kept for 30 days, in case you move back. After that they’re deleted for good.",
    );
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
