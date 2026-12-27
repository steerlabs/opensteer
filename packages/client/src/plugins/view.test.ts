import type { PluginInstallationView, PluginSummaryView } from "@opensteer/protocol";
import { describe, expect, it } from "vitest";
import { unwrapRpcResult } from "../host/rpc-result.js";
import { MockHostClient } from "../mock/mock-host-client.js";
import { mockMacBookDeviceId, mockMainDeviceId } from "../mock/mock-device-ids.js";
import {
  computersOff,
  macAppsNote,
  pluginComputerRemoval,
  pluginInstallView,
  pluginRemoval,
  pluginVersionView,
  pluginView,
  type PluginView,
} from "./view.js";

const client = new MockHostClient({ latencyMs: 0 });
await client.load();
const { plugins } = unwrapRpcResult(await client.rpc["plugins.installed.list"]({}));
const { machines } = client.getSnapshot();
const catalog = unwrapRpcResult(await client.rpc["plugins.catalog.list"]({})).items;
client.dispose();
const plugin = (name: string) => plugins.find((each) => each.name === name)!;
const needs = (view: PluginView) =>
  view.needs.map(({ title, action }) => [title, action?.label ?? null]);

describe("a plugin", () => {
  it("says what it is, that it works, and asks for nothing when nothing is needed", () => {
    expect(pluginView(plugin("Linear"))).toEqual({
      icon: "linear",
      title: "Linear",
      description: plugin("Linear").description,
      facts: ["From the catalog", "Runs in Opensteer"],
      state: { label: "Working", tone: "ok" },
      note: null,
      needs: [],
      summary: { label: "Working", tone: "ok" },
    });
  });

  it("asks for the account it can't work without", () => {
    const view = pluginView(plugin("GitHub"));
    expect(view.state).toEqual({ label: "Not set up", tone: "attention" });
    expect(needs(view)).toEqual([["Connect your GitHub account", "Connect"]]);
    expect(view.needs[0]!.action).toMatchObject({
      kind: "account",
      target: { pluginId: plugin("GitHub").id, scope: "app" },
    });
    expect(view.summary).toEqual({ label: "Connect an account", tone: "attention" });
  });

  it("asks for what macOS keeps off on the Mac itself, and says where to go from elsewhere", () => {
    const calendar = plugin("Calendar");
    const here = pluginView(calendar, { hereId: mockMacBookDeviceId });
    // One name for it, wherever it is said.
    expect(here.state).toEqual({ label: "Off in macOS", tone: "attention" });
    expect(here.summary).toEqual({ label: "Off in macOS", tone: "attention" });
    expect(here.needs[0]).toMatchObject({
      title: "Off in macOS",
      detail: "Allow Calendar for Opensteer Calendar.",
      action: { kind: "permissions", app: { bundleId: "com.opensteer.plugin.apple-calendar" } },
    });
    const away = pluginView(calendar, { hereId: mockMainDeviceId });
    expect(away.needs[0]).toMatchObject({
      title: "Off in macOS on Alex's MacBook Pro",
      detail:
        "On Alex's MacBook Pro, open Opensteer, go to Settings › Plugins › Calendar and press Turn on.",
      action: null,
    });
  });

  it("says No access where that is what the person set the computer to", () => {
    const macBook = machines.find(({ id }) => id === mockMacBookDeviceId)!;
    const off = computersOff([
      {
        ...macBook,
        access: { ...macBook.access!, policy: { ...macBook.access!.policy, use: false } },
      },
    ]);
    expect(computersOff(machines).size).toBe(0);
    const noAccess = { label: "No access", tone: "muted" };
    // Both plugins on that Mac say the same, and neither asks for anything there.
    for (const name of ["Messages", "Calendar"])
      expect(pluginView(plugin(name), { off, deviceId: mockMacBookDeviceId })).toMatchObject({
        needs: [],
        summary: noAccess,
      });
    expect(pluginView(plugin("Calendar"), { off }).summary).toEqual(noAccess);
    expect(pluginView(plugin("Messages"), { off }).summary).toEqual({
      label: "Working on Mac mini",
      tone: "ok",
    });
  });

  it("still works where it can while another Mac needs something", () => {
    const messages = plugin("Messages");
    expect(pluginView(messages).state).toEqual({ label: "Working", tone: "ok" });
    const [mini, macBook] = messages.server!.installations;
    const failed = pluginView({
      ...messages,
      server: {
        ...messages.server!,
        installations: [
          mini!,
          { ...macBook!, state: "failed", lastError: "Its copy on this Mac is damaged." },
        ],
      },
    });
    expect(failed.state).toEqual({ label: "Working on Mac mini", tone: "ok" });
    // The Mac opens a plugin's app itself, so there is nothing to start.
    expect(needs(failed)).toEqual([["It isn’t working on Alex's MacBook Pro", null]]);
    expect(failed.needs[0]!.detail).toBe("Its copy on this Mac is damaged.");
  });

  it("offers an update an agent's change holds back, and a sign-in a new version needs", () => {
    const edited = pluginView(plugin("Resend"));
    expect(edited.facts[0]).toBe("From the catalog, changed by an agent");
    expect(edited.state.label).toBe("Working");
    expect(edited.needs[0]).toMatchObject({
      title: "Update available",
      detail:
        "An agent changed this plugin, so it doesn’t update by itself. Updating replaces the changes.",
      action: { kind: "update", label: "Update" },
      blocks: false,
    });
    const signIn = pluginView(plugin("Stripe"));
    expect(signIn).toMatchObject({
      state: { label: "Working" },
      summary: { label: "Update asks for something new", tone: "attention" },
      needs: [
        {
          title: "The new version asks for something new",
          detail: "Once updated, Stripe doesn’t work until you’ve allowed it.",
          action: { kind: "update", label: "Update" },
          blocks: false,
        },
      ],
    });
    // Updated and closed half way: its saved account is only allowed again, or the way back.
    const stripe = plugin("Stripe");
    const halfWay = pluginView({
      ...stripe,
      update: "current",
      accounts: stripe.accounts.map((each) => ({ ...each, readiness: "consent-needs-review" })),
    });
    expect(halfWay).toMatchObject({
      state: { label: "Not set up" },
      summary: { label: "Allow again" },
      needs: [{ title: "Allow Stripe again", action: { kind: "account", label: "Allow" } }],
    });
    expect(halfWay.needs[0]!.detail).toContain("choose another one under Versions");
  });

  it("says a plugin is off, or didn't build, before anything else", () => {
    expect(pluginView(plugin("Weather notes")).summary).toEqual({ label: "Off", tone: "muted" });
    const off: PluginSummaryView = { ...plugin("GitHub"), decision: "refuse" };
    // Off, it needs nothing now; its page still says what it will need.
    expect(pluginView(off)).toMatchObject({
      summary: { label: "Off" },
      needs: [{ title: "Connect your GitHub account" }],
    });
    const broken = pluginView(plugin("Invoice parser"));
    expect(broken.state).toEqual({ label: "Not working", tone: "error" });
    expect(needs(broken)).toEqual([["It didn’t build", null]]);
  });

  it("follows its computers when they stop or go away", () => {
    const ferry = plugin("Ferry tracker");
    const at = (state: "stopped" | "offline"): PluginSummaryView => ({
      ...ferry,
      server: {
        ...ferry.server!,
        installations: ferry.server!.installations.map((place) => ({ ...place, state })),
      },
    });
    expect(pluginView(at("offline")).state).toEqual({
      label: "Mac mini is offline",
      tone: "muted",
    });
    expect(pluginView(at("stopped")).state).toEqual({ label: "Stopped", tone: "muted" });
    const nowhere = pluginView({ ...ferry, server: { ...ferry.server!, installations: [] } });
    expect(nowhere.facts[1]).toBe("Not on a computer");
    expect(needs(nowhere)).toEqual([["Choose which computer it runs on", "Choose"]]);
  });
});

it("waits for a Mac that was away since the plugin was put on it, whose macOS nobody has asked", () => {
  const [calendar, messages] = [plugin("Calendar"), plugin("Messages")];
  const unseen = (place: PluginInstallationView): PluginInstallationView => ({
    ...place,
    state: "offline",
    permissions: place.permissions.map((each) => ({ ...each, state: "unknown" })),
  });
  const on = (each: PluginSummaryView, installations: PluginInstallationView[]) =>
    pluginView({ ...each, server: { ...each.server!, installations } });
  const [macBook] = calendar.server!.installations;
  const waiting = { label: "Waiting for Alex's MacBook Pro", tone: "muted" };
  expect(on(calendar, [unseen(macBook!)])).toMatchObject({
    state: waiting,
    summary: waiting,
    needs: [],
  });
  // One that said so before it went away is only offline.
  const granted = macBook!.permissions.map((each) => ({ ...each, state: "granted" as const }));
  expect(on(calendar, [{ ...macBook!, state: "offline", permissions: granted }]).state.label).toBe(
    "Alex's MacBook Pro is offline",
  );
  const [mini, other] = messages.server!.installations;
  expect(on(messages, [mini!, unseen(other!)]).state.label).toBe("Working on Mac mini");
});

it("says what the chosen version waits for, newer or older, and nothing of any other", () => {
  const messages = plugin("Messages");
  /** Mac mini has the first version given and the MacBook the other, in this state. */
  const at = (
    chosenVersion: number,
    on: readonly [number, number],
    state: PluginInstallationView["state"] = "running",
    refused = false,
  ): PluginSummaryView => ({
    ...messages,
    chosenVersion,
    version: on.includes(chosenVersion) ? chosenVersion : Math.max(...on),
    server: {
      ...messages.server!,
      installations: messages.server!.installations.map((place, index) => ({
        ...place,
        version: on[index]!,
        state: index ? state : place.state,
        refusal:
          index && refused ? { version: chosenVersion, reason: "It did not open there." } : null,
      })),
    },
  });
  const row = (from: PluginSummaryView, version: number) => {
    const { choice, note } = pluginVersionView(from, { version, active: version === from.version });
    return [note, choice?.label ?? null];
  };
  const [use, keep] = ["Use this version", "Keep this version"];
  expect(row(at(3, [2, 2]), 3)).toEqual(["Installing…", null]);
  expect(row(at(3, [3, 2], "offline"), 3)).toEqual(["Waiting for Alex's MacBook Pro", null]);
  // Back to an earlier one that a Mac which is away does not have yet.
  const back = at(2, [2, 3], "offline");
  expect(row(back, 2)).toEqual(["Waiting for Alex's MacBook Pro", null]);
  expect(row(back, 3)).toEqual([null, use]);
  // While no computer has the chosen one, the one in use undoes the choice.
  expect(row(at(3, [2, 2]), 2)).toEqual([null, keep]);
  // One that could not take it said so, newer or older, and one press tries it there again.
  const refused = "Couldn’t be installed on Alex's MacBook Pro";
  expect(row(at(3, [3, 2], "running", true), 3)).toEqual([refused, "Try again"]);
  expect(row(at(2, [2, 3], "running", true), 2)).toEqual([refused, "Try again"]);
  expect(row(at(3, [3, 2], "offline", true), 3)).toEqual([refused, null]);
  expect(row(at(3, [3, 3]), 3)).toEqual([null, null]);
  // A choice can leave a computer on a different version.
  for (const current of [at(3, [3, 3], "offline"), at(3, [3, 2], "running", true)]) {
    const { choice } = pluginVersionView(current, { version: 1, active: false });
    expect.soft(choice?.confirm).toBe("Choosing version 1 of Messages keeps your local data.");
  }
  const linear = plugin("Linear");
  expect(row(linear, linear.chosenVersion!)).toEqual([null, null]);
});

describe("an update that could not be installed", () => {
  it("says so once, without calling the plugin broken, and which version keeps working", () => {
    const linear = plugin("Linear");
    const failed = pluginView({ ...linear, update: "failed" });
    expect(failed).toMatchObject({
      state: { label: "Working", tone: "ok" },
      summary: { label: "Working", tone: "ok" },
      needs: [],
      note: `The newest version couldn’t be installed. Version ${linear.version} keeps working.`,
    });
    const messages = plugin("Messages");
    const [mini, macBook] = messages.server!.installations;
    const at = (refusal: PluginInstallationView["refusal"]) =>
      pluginView({
        ...messages,
        version: 3,
        chosenVersion: 3,
        server: {
          ...messages.server!,
          installations: [
            { ...mini!, version: 3 },
            { ...macBook!, version: 2, refusal },
          ],
        },
      });
    const one = at({ version: 3, reason: "Messages did not open on this Mac." });
    expect(one.note).toBe(
      "Version 3 couldn’t be installed on Alex's MacBook Pro. Version 2 keeps working.",
    );
    // A computer that has not taken it yet has not refused it.
    expect(at(null).note).toBeNull();
    expect(one.state).toEqual({ label: "Working", tone: "ok" });
  });
});

describe("the note that macOS asks for each plugin", () => {
  const upgraded = plugins.map((each) =>
    each.server?.app
      ? {
          ...each,
          server: {
            ...each.server,
            installations: each.server.installations.map((place) => ({
              ...place,
              permissions: place.permissions.map((entry) => ({
                ...entry,
                state: "requestable" as const,
              })),
            })),
          },
        }
      : each,
  );
  it("names those off on this Mac and turns on the first, with nothing to do elsewhere", () => {
    expect(macAppsNote(upgraded, { hereId: mockMacBookDeviceId })).toMatchObject({
      text: "Calendar and Messages are small apps of their own, so macOS asks for each one.",
      turnOn: { name: "Calendar", app: { bundleId: "com.opensteer.plugin.apple-calendar" } },
    });
    // Mac mini has Messages only.
    expect(macAppsNote(upgraded, { hereId: mockMainDeviceId })?.text).toBe(
      "Messages is a small app of its own, so macOS asks for it.",
    );
  });
  it("says where to go from anywhere else, and nothing once every one is on", () => {
    const away = macAppsNote(upgraded, { deviceId: mockMacBookDeviceId });
    expect(away).toEqual({
      text: "Calendar and Messages are small apps of their own, so macOS asks for each one. On Alex's MacBook Pro, open Opensteer, go to Settings › Plugins and press Turn on.",
      turnOn: null,
    });
    const off = new Set<string>([mockMacBookDeviceId]);
    expect(macAppsNote(upgraded, { deviceId: mockMacBookDeviceId, off })).toBeNull();
    expect(macAppsNote(plugins, { hereId: mockMainDeviceId, deviceId: mockMainDeviceId })).toBe(
      null,
    );
  });
});

describe("removing a plugin", () => {
  it("says first that texting Opensteer stops, where that is what it carries", () => {
    const messages = plugin("Messages");
    expect(pluginRemoval({ plugin: messages, hosted: null })).toEqual({
      label: "Remove Messages",
      title: "Remove Messages from every computer?",
      lines: [
        "Texting Opensteer through iMessage stops.",
        "Opensteer forgets this plugin’s settings on Mac mini and Alex's MacBook Pro.",
        "Removal can delete data this plugin saved in Opensteer.",
        "Opensteer tries to delete the plugin data it manages.",
        "If you add it again, it starts with everything its Mac allows, and macOS may ask again.",
      ],
      confirm: "Remove",
    });
    const [mini, macBook] = messages.server!.installations;
    expect(pluginComputerRemoval("Messages", mini!).lines[0]).toBe(
      "Texting Opensteer through iMessage stops, because it runs on Mac mini.",
    );
    expect(pluginComputerRemoval("Messages", macBook!)).toMatchObject({
      title: "Remove Messages from Alex's MacBook Pro?",
      lines: [
        "Opensteer tries to delete the plugin data it manages.",
        "What you chose for it there is forgotten, and macOS may ask again if you add it back. It stays on your other computers.",
      ],
    });
  });

  it("warns about other versions’ files on offline computers even with an independent server", () => {
    const notes = plugin("Notes search");
    const server = notes.server!;
    const installations = plugin("Messages").server!.installations.map(({ name, deviceId }) => ({
      ...server.installations[0]!,
      name,
      deviceId,
      state: "offline" as const,
    }));
    const remove = (kind: "launch" | "attach") =>
      pluginRemoval({
        plugin: { ...notes, server: { ...server, kind, installations } },
        hosted: null,
      }).lines;
    const offline =
      "Files on Mac mini and Alex's MacBook Pro may remain even after they reconnect.";
    expect.soft(remove("launch").join(" ")).toContain(offline);
    const attached = remove("attach").join(" ");
    expect.soft(attached).toContain(offline);
    expect.soft(attached).toContain("delete any data it managed for other versions");
    expect.soft(attached).toContain("leaves the server’s own files alone");
    const single = pluginComputerRemoval(notes.name, installations[0]!, [], "attach").lines.join(
      " ",
    );
    expect.soft(single).toContain("delete any data it managed for other versions");
    expect(single).toContain("Files on Mac mini may remain even after it reconnects.");
  });

  it("warns about past installations when the current version has no server", () => {
    const notes = plugin("Notes search");
    // The Home no longer lists retired copies or the names of their computers.
    const removal = pluginRemoval({
      plugin: { ...notes, server: null, version: 2, chosenVersion: 2 },
      hosted: null,
    });
    const message = removal.lines.join(" ");
    expect
      .soft(message)
      .toContain("may delete any data it managed for other versions on any computer");
    expect
      .soft(message)
      .toContain("Files on offline computers may remain even after they reconnect");
    expect(message).not.toContain(notes.server!.installations[0]!.name);
  });

  it.each([false, true])(
    "warns about cloud data and keeps connected accounts (public %s)",
    (isPublic) => {
      expect(
        pluginRemoval({ plugin: plugin("Linear"), hosted: { public: isPublic } as never }).lines,
      ).toEqual([
        "What you chose for it is forgotten.",
        "Removal can delete data this plugin saved in Opensteer.",
        "Opensteer may delete any data it managed for other versions on any computer. Files on offline computers may remain even after they reconnect.",
        "If you add it again, it starts with everything allowed.",
        "Opensteer requests deletion of the cloud copy and its saved data. Any share links may still work until deletion finishes.",
        "The accounts you connected stay saved.",
      ]);
    },
  );
});

describe("installing a plugin", () => {
  it("says where it runs and what it needs in macOS, with the Mac the person is at first", () => {
    const notes = catalog.find((entry) => entry.runsOn)!;
    const view = pluginInstallView(notes, machines, mockMacBookDeviceId);
    expect(view.title).toBe(`Install ${notes.name}?`);
    expect(view.needs).toBe("Needs a Mac");
    expect(view.lines[0]).toMatch(/^Runs on the Mac you choose\. \d+ MB to download\.$/u);
    expect(view.places[0]).toEqual({
      deviceId: mockMacBookDeviceId,
      name: "Alex's MacBook Pro",
      away: null,
    });
    // One that is away says so in the words of Devices, and comes after those that are there.
    const asleep = machines.map((machine) =>
      machine.id === mockMacBookDeviceId ? { ...machine, status: "offline" as const } : machine,
    );
    expect(pluginInstallView(notes, asleep, mockMacBookDeviceId).places).toContainEqual({
      deviceId: mockMacBookDeviceId,
      name: "Alex's MacBook Pro",
      away: "Asleep",
    });
    expect(pluginInstallView(notes, asleep, mockMacBookDeviceId).places[0]!.away).toBeNull();
    const server = machines.map((machine) =>
      machine.id === mockMacBookDeviceId
        ? { ...machine, kind: "server" as const, status: "offline" as const }
        : machine,
    );
    expect(pluginInstallView(notes, server, null).places).toContainEqual(
      expect.objectContaining({ deviceId: mockMacBookDeviceId, away: "Not responding" }),
    );
    expect(view.places.map(({ name }) => name)).not.toContain("Pixel 7");
    expect(view.blocked).toBeNull();
    expect(pluginInstallView(notes, [], null)).toMatchObject({
      places: [],
      blocked: "Add a Mac in Devices first.",
    });
  });

  it("says a plugin Opensteer runs itself is kept apart from the person's things", () => {
    const view = pluginInstallView(
      {
        id: "mail",
        name: "Mail",
        description: "Read and send mail.",
        iconRef: null,
        auth: [{ kind: "oauth2", method: "oauth", label: "Sign in" }],
        runsOn: null,
        pluginId: null,
      },
      machines,
      null,
    );
    expect(view).toMatchObject({
      needs: null,
      lines: ["Runs in Opensteer, apart from your files and apps.", "You connect an account next."],
      places: [],
      blocked: null,
    });
  });
});
