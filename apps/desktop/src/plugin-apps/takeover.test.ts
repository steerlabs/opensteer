import { constants, existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { takeOverEarlierHelpers } from "./takeover.js";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

const messages = "com.opensteer.plugin.apple-messages";
const computerUse = "com.opensteer.computer-use";
const quitComputerUse = `quit ${computerUse}`;
const quitAppleData = "quit com.opensteer.data";
const resetComputerUse = [
  "AddressBook",
  "AppleEvents",
  "Calendar",
  "Reminders",
  "SystemPolicyAllFiles",
].map((service) => `tccutil reset ${service} ${computerUse}`);
/** The Computer Use that served the Apple plugins. */
const earlierPlist = { CFBundleVersion: "1", OpensteerProtocolVersion: 11 };
const plist = "Computer Use/Opensteer Computer Use.app/Contents/Info.plist";
const sent = (key: string, sentAt?: string) => ({ [key]: { key, ...(sentAt ? { sentAt } : {}) } });

async function earlierMac() {
  const home = await mkdtemp("/private/tmp/osto-");
  cleanups.push(() => rm(home, { force: true, recursive: true }));
  const support = path.join(home, "Library", "Application Support", "Opensteer");
  const write = async (file: string, value: unknown) => {
    await mkdir(path.dirname(path.join(support, file)), { recursive: true });
    await writeFile(path.join(support, file), JSON.stringify(value));
  };
  const steps: string[] = [];
  /** Opensteer is ended once it has done this many of them. */
  const ending = { after: Number.POSITIVE_INFINITY };
  const alive = () => {
    if (steps.length >= ending.after) throw new Error("ended");
  };
  const step = (name: string) => {
    alive();
    steps.push(name);
  };
  const guard = {
    quit: vi.fn(async (bundleId: string) => step(`quit ${bundleId}`)),
    verifyPeer: vi.fn(async () => undefined),
  };
  const replaceComputerUse = vi.fn(async () => {
    step("replace computer use");
    await write(plist, { CFBundleVersion: "2", OpensteerProtocolVersion: 13 });
  });
  const run = vi.fn(async (file: string, args: readonly string[]) => {
    if (file === "/usr/bin/plutil") return await readFile(args.at(-1)!, "utf8");
    step([path.basename(file), ...args].join(" "));
    return "";
  });
  return {
    ending,
    guard,
    replaceComputerUse,
    sends: async () =>
      JSON.parse(
        await readFile(
          path.join(
            support,
            "Plugins",
            "com.opensteer.plugin.apple-messages",
            "imessage-sends.json",
          ),
          "utf8",
        ),
      ) as unknown,
    steps,
    support,
    takeOver: () =>
      takeOverEarlierHelpers({ guard, homeDirectory: home, log: alive, replaceComputerUse, run }),
    write,
  };
}

// Both helpers are taken over under the lock only macOS has.
describe.skipIf(process.platform !== "darwin")("takeOverEarlierHelpers", () => {
  it("only sees that neither helper runs on a Mac that had none", async () => {
    const h = await earlierMac();
    await h.takeOver();
    // One that lost its folder may still run.
    expect(h.steps).toEqual([quitComputerUse, quitAppleData]);
    expect(await readdir(h.support)).toEqual(["Computer Use"]);
    // Computer Use is set up later, and is nothing to take over from.
    h.steps.length = 0;
    await h.replaceComputerUse();
    await h.takeOver();
    expect(h.steps).toEqual(["replace computer use", quitAppleData]);
  });

  it("quits Apple Data, hands over what it sent, and leaves it no way back", async () => {
    const h = await earlierMac();
    await h.write("Apple Data/Opensteer Apple Data.app/Contents/Info.plist", {});
    await h.write("Apple Data/imessage-sends.json", {
      ...sent("both", "2026-12-01T00:00:00Z"),
      ...sent("theirs"),
    });
    await h.write("Plugins/com.opensteer.plugin.apple-messages/imessage-sends.json", {
      ...sent("both"),
      ...sent("own", "2026-12-02T00:00:00Z"),
    });
    await h.takeOver();
    // Messages reads its record as it starts, so it is not running while that is written.
    expect(h.steps).toEqual([
      quitComputerUse,
      quitAppleData,
      `quit ${messages}`,
      "tccutil reset All com.opensteer.data",
    ]);
    // A reply either of them saw sent was sent; one that may have been is not forgotten.
    expect(await h.sends()).toEqual({
      ...sent("both", "2026-12-01T00:00:00Z"),
      ...sent("own", "2026-12-02T00:00:00Z"),
      ...sent("theirs"),
    });
    expect(await readdir(h.support)).toEqual(["Apple Data", "Computer Use", "Plugins"]);
    expect((await stat(path.join(h.support, "Apple Data"))).isFile()).toBe(true);

    h.steps.length = 0;
    await h.takeOver();
    expect(h.steps).toEqual([quitAppleData]);
  });

  it("leaves Apple Data no way back when it was cut short after moving it", async () => {
    const h = await earlierMac();
    await h.write("Apple Data (removed)/Opensteer Apple Data.app/Contents/Info.plist", {});
    await h.takeOver();
    expect(await readdir(h.support)).toEqual(["Apple Data", "Computer Use"]);
    expect((await stat(path.join(h.support, "Apple Data"))).isFile()).toBe(true);
  });

  it("hands nothing over while Messages is being started, or is at work", async () => {
    const h = await earlierMac();
    await h.write("Apple Data/imessage-sends.json", sent("one"));
    await h.write(`Plugins/${messages}/imessage-sends.json`, sent("own"));
    h.guard.quit.mockImplementation(async (bundleId) => {
      if (bundleId === messages) throw new Error("busy");
    });
    await expect(h.takeOver()).rejects.toThrow("busy");
    expect(await h.sends()).toEqual(sent("own"));

    // Another Opensteer is starting it, for as long as it holds this.
    const held = await open(
      path.join(h.support, "Plugins", "apple-messages.lock"),
      constants.O_RDWR | constants.O_CREAT | 0x20,
    );
    h.guard.quit.mockImplementation(async () => undefined);
    const taking = h.takeOver();
    await vi.waitFor(() => expect(h.guard.quit).toHaveBeenCalledTimes(4));
    expect(await h.sends()).toEqual(sent("own"));
    await held.close();
    await taking;
    expect(await h.sends()).toEqual({ ...sent("one"), ...sent("own") });
  });

  it("takes no record through a link, from or to", async () => {
    for (const linked of [
      "Apple Data",
      "Apple Data/imessage-sends.json",
      "Plugins",
      `Plugins/${messages}`,
      `Plugins/${messages}/imessage-sends.json`,
    ]) {
      const h = await earlierMac();
      await h.write("Apple Data/imessage-sends.json", sent("one"));
      await h.write(`Plugins/${messages}/imessage-sends.json`, sent("own"));
      const file = path.join(h.support, linked);
      const away = path.join(h.support, "elsewhere");
      await rename(file, away);
      await symlink(away, file);
      await expect(h.takeOver(), linked).rejects.toThrow(/link/u);
      expect(await h.sends(), linked).toEqual(sent("own"));
    }
  });

  it("changes nothing while Apple Data is still at work, and starts over", async () => {
    const h = await earlierMac();
    await h.write("Apple Data/imessage-sends.json", sent("one"));
    h.guard.quit.mockImplementation(async (bundleId) => {
      if (bundleId === "com.opensteer.data") throw new Error("busy");
    });
    await expect(h.takeOver()).rejects.toThrow("busy");
    expect(await readdir(h.support)).toEqual(["Apple Data", "Computer Use"]);
    expect((await stat(path.join(h.support, "Apple Data"))).isDirectory()).toBe(true);
    h.guard.quit.mockImplementation(async () => undefined);
    await h.takeOver();
    expect(await h.sends()).toEqual(sent("one"));
  });

  it("does the same for the Computer Use that served Messages before it", async () => {
    const h = await earlierMac();
    await h.write(plist, earlierPlist);
    await h.write("Computer Use/imessage-sends.json", sent("one", "2026-11-01T00:00:00Z"));
    await h.takeOver();
    // Replaced first: nothing is handed over while the one that sends could still run.
    expect(h.steps).toEqual([
      quitComputerUse,
      "replace computer use",
      quitComputerUse,
      `quit ${messages}`,
      ...resetComputerUse,
      quitAppleData,
    ]);
    expect(await h.sends()).toEqual(sent("one", "2026-11-01T00:00:00Z"));
    expect(await readdir(path.join(h.support, "Computer Use"))).not.toContain(
      "imessage-sends.json",
    );
    h.steps.length = 0;
    await h.takeOver();
    expect(h.steps).toEqual([quitAppleData]);
  });

  it("stops while a busy Computer Use that serves Messages stays, and tries again", async () => {
    const h = await earlierMac();
    await h.write(plist, earlierPlist);
    await h.write("Computer Use/imessage-sends.json", sent("one"));
    // It would not quit, so it was left as it is.
    h.replaceComputerUse.mockImplementationOnce(async () => undefined);
    await expect(h.takeOver()).rejects.toThrow("still at work");
    expect(h.steps).toEqual([quitComputerUse]);
    expect(existsSync(path.join(h.support, "Plugins"))).toBe(false);
    await h.takeOver();
    expect(await h.sends()).toEqual(sent("one"));
  });

  it.each([
    { state: "whole", contents: earlierPlist },
    { state: "damaged", contents: {} },
    { state: "gone", contents: null },
  ])("waits for a Computer Use that runs on, its app $state", async ({ contents }) => {
    const h = await earlierMac();
    if (contents) await h.write(plist, contents);
    await h.write("Computer Use/imessage-sends.json", sent("one"));
    // The guard says no while any copy runs, whoever vouches for it.
    h.guard.quit.mockRejectedValueOnce(new Error("still runs"));
    await expect(h.takeOver()).rejects.toThrow("still runs");
    // Its app is left alone too: whoever replaces it has to know that one runs on.
    expect(h.steps).toEqual([]);
    expect(existsSync(path.join(h.support, "Plugins"))).toBe(false);

    if (contents) {
      // Another was started as the app was replaced.
      h.guard.quit
        .mockImplementationOnce(async () => undefined)
        .mockRejectedValueOnce(new Error("still runs"));
      await expect(h.takeOver()).rejects.toThrow("still runs");
      expect(h.steps).toEqual(["replace computer use"]);
      expect(existsSync(path.join(h.support, "Plugins"))).toBe(false);
    }

    h.steps.length = 0;
    await h.takeOver();
    expect(await h.sends()).toEqual(sent("one"));
    expect(h.steps).toEqual([
      quitComputerUse,
      `quit ${messages}`,
      ...(contents ? resetComputerUse : []),
      quitAppleData,
    ]);
  });

  it.each([
    { been: "the first time", before: false },
    { been: "after an older Opensteer put its helper back", before: true },
  ])("finishes what is missing wherever it was ended, $been", async ({ before }) => {
    for (let after = 0; ; after += 1) {
      const h = await earlierMac();
      if (before) await h.takeOver();
      h.steps.length = 0;
      await rm(path.join(h.support, "Apple Data"), { force: true });
      await h.write(plist, earlierPlist);
      await h.write("Computer Use/imessage-sends.json", sent("one", "2026-11-01T00:00:00Z"));
      await h.write("Apple Data/imessage-sends.json", sent("two"));
      h.ending.after = after;
      const ended = await h.takeOver().then(
        () => false,
        () => true,
      );
      h.ending.after = Number.POSITIVE_INFINITY;
      await h.takeOver();

      const taken = h.steps.filter((step) => step.startsWith("tccutil"));
      expect(new Set(taken), `ended after ${after}`).toEqual(
        new Set([...resetComputerUse, "tccutil reset All com.opensteer.data"]),
      );
      expect(await h.sends()).toEqual({
        ...sent("one", "2026-11-01T00:00:00Z"),
        ...sent("two"),
      });
      expect(existsSync(path.join(h.support, "Computer Use", "imessage-sends.json"))).toBe(false);
      expect((await stat(path.join(h.support, "Apple Data"))).isFile()).toBe(true);
      expect(existsSync(path.join(h.support, "Apple Data (removed)"))).toBe(false);
      h.steps.length = 0;
      await h.takeOver();
      expect(h.steps).toEqual([quitAppleData]);
      if (!ended) {
        // Every step was one it was ended before.
        expect(after).toBeGreaterThan(resetComputerUse.length);
        break;
      }
    }
  });
});
