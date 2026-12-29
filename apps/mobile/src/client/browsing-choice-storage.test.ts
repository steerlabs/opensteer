import { expect, test, vi } from "vitest";
import {
  BrowserPreferences,
  clearBrowserPreferences,
  startPagePinLimit,
} from "@opensteer/client/host";
import { createBrowsingChoiceStorage } from "./browsing-choice-storage.js";

const prior = "opensteer.browse-with.v2:prior";
const other = "opensteer.browse-with.v2:other";
const next = "opensteer.browse-with.v2:next";

test("holds edits across a transient read failure and merges them with existing choices", () => {
  let bytes = JSON.stringify({ [prior]: "mobile", [other]: "desktop" });
  const file = {
    exists: true,
    get size() {
      return bytes.length;
    },
    textSync: vi
      .fn(() => bytes)
      .mockImplementationOnce(() => {
        throw new Error("file protection refused the read");
      })
      .mockImplementationOnce(() => {
        throw new Error("file protection refused the read");
      }),
    create: vi.fn(),
    writeSync: vi.fn((value: string) => {
      bytes = value;
    }),
  };
  const storage = createBrowsingChoiceStorage(file);
  expect(storage.getItem(prior)).toBeNull();
  storage.removeItem(other);
  expect(file.writeSync).not.toHaveBeenCalled();
  storage.setItem(next, "phone");
  expect(JSON.parse(bytes)).toEqual({ [prior]: "mobile", [next]: "phone" });
  expect(storage.keys()).toEqual([prior, next]);
  expect(storage.getItem(prior)).toBe("mobile");
  expect(storage.getItem(other)).toBeNull();
  expect(file.textSync).toHaveBeenCalledTimes(3);
});

test.each(["missing", "oversize", "corrupt"] as const)(
  "caches confirmed %s files as empty and serves subsequent reads from memory",
  (condition) => {
    const size = vi.fn(() => (condition === "oversize" ? 65_537 : 10));
    const file = {
      exists: condition !== "missing",
      get size() {
        return size();
      },
      textSync: vi.fn(() => {
        if (condition === "missing") throw new Error("ENOENT: no such file or directory");
        return "not json";
      }),
      create: vi.fn(),
      writeSync: vi.fn(),
    };
    const storage = createBrowsingChoiceStorage(file);
    expect(storage.keys()).toEqual([]);
    expect(storage.getItem(prior)).toBeNull();
    expect(size).toHaveBeenCalledTimes(1);
    expect(file.textSync).toHaveBeenCalledTimes(condition === "oversize" ? 0 : 1);
  },
);

test("preserves prior choices when a protected file briefly reports that it does not exist", () => {
  let readable = false;
  let bytes = JSON.stringify({ [prior]: "mobile" });
  const file = {
    get exists() {
      return readable;
    },
    get size() {
      return readable ? bytes.length : 0;
    },
    textSync() {
      if (!readable) throw new Error("You don’t have permission to view this file.");
      return bytes;
    },
    create: vi.fn(),
    writeSync(value: string) {
      bytes = value;
    },
  };
  const storage = createBrowsingChoiceStorage(file);
  storage.setItem(next, "phone");
  expect(JSON.parse(bytes)).toEqual({ [prior]: "mobile" });
  readable = true;
  storage.setItem(other, "desktop");
  expect(JSON.parse(bytes)).toEqual({ [prior]: "mobile", [next]: "phone", [other]: "desktop" });
  expect(file.create).not.toHaveBeenCalled();
});

test("retries a read and merges pending choices when another file appeared before creation", () => {
  let bytes = JSON.stringify({ [prior]: "mobile" });
  const file = {
    exists: false,
    size: 0,
    textSync: vi
      .fn(() => bytes)
      .mockImplementationOnce(() => {
        throw new Error(
          "The file “browsing-choices.json” couldn’t be opened because there is no such file.",
        );
      }),
    create: vi.fn(() => {
      throw new Error("File already exists.");
    }),
    writeSync(value: string) {
      bytes = value;
    },
  };
  const storage = createBrowsingChoiceStorage(file);
  expect(storage.keys()).toEqual([]);
  storage.setItem(next, "phone");
  expect(file.create).toHaveBeenCalledExactlyOnceWith({ intermediates: true, overwrite: false });
  expect(storage.getItem(next)).toBe("phone");
  expect(JSON.parse(bytes)).toEqual({ [prior]: "mobile", [next]: "phone" });
});

test("keeps New tab pins, in order, across a restart for the same person", () => {
  let bytes = "";
  const file = {
    get exists() {
      return bytes !== "";
    },
    get size() {
      return bytes.length;
    },
    textSync() {
      if (bytes === "") throw new Error("ENOENT: no such file or directory");
      return bytes;
    },
    create: vi.fn(),
    writeSync(value: string) {
      bytes = value;
    },
  };
  const scope = { deploymentId: "dep", userId: "user" } as const;
  const before = new BrowserPreferences(createBrowsingChoiceStorage(file));
  before.setScope(scope);
  before.pinnedItems = ["site:https://example.com", "plugin:trip"];
  expect(Object.keys(JSON.parse(bytes))).toEqual([
    "opensteer.pinned.v1:dep:user:0",
    "opensteer.pinned.v1:dep:user:1",
  ]);
  const after = new BrowserPreferences(createBrowsingChoiceStorage(file));
  after.setScope(scope);
  expect(after.pinnedItems).toEqual(["site:https://example.com", "plugin:trip"]);
  after.pinnedItems = ["plugin:trip"];
  const again = new BrowserPreferences(createBrowsingChoiceStorage(file));
  again.setScope(scope);
  expect(again.pinnedItems).toEqual(["plugin:trip"]);
});

test.each(["create", "write"])(
  "saves the full Favorites list with the next choice after a refused %s",
  (step) => {
    let bytes = step === "create" ? "" : "{}";
    let full = step === "create";
    const file = {
      get exists() {
        return bytes !== "";
      },
      get size() {
        return bytes.length;
      },
      textSync() {
        if (bytes === "") throw new Error("ENOENT: no such file or directory");
        return bytes;
      },
      create() {
        if (full) throw new Error("storage full");
        bytes = "{}";
      },
      writeSync(value: string) {
        if (full) throw new Error("storage full");
        bytes = value;
      },
    };
    const scope = { deploymentId: "dep", userId: "user" };
    const before = new BrowserPreferences(createBrowsingChoiceStorage(file));
    before.setScope(scope);
    before.togglePinnedItem("plugin:trip");
    if (step === "write") expect(Object.values(JSON.parse(bytes))).toEqual(["plugin:trip"]);

    full = true;
    before.togglePinnedItem("plugin:maps");
    expect(before.pinnedItems).toEqual(["plugin:trip", "plugin:maps"]);
    full = false;
    before.pickBrowser({ kind: "guest" });

    const after = new BrowserPreferences(createBrowsingChoiceStorage(file));
    after.setScope(scope);
    expect(after.browserChoice).toEqual({ kind: "guest" });
    expect(after.pinnedItems).toEqual(["plugin:trip", "plugin:maps"]);
  },
);

test("keeps the New tab place last chosen across a restart, for that person only", () => {
  let bytes = "";
  const file = {
    get exists() {
      return bytes !== "";
    },
    get size() {
      return bytes.length;
    },
    textSync() {
      if (bytes === "") throw new Error("ENOENT: no such file or directory");
      return bytes;
    },
    create: vi.fn(),
    writeSync(value: string) {
      bytes = value;
    },
  };
  const before = new BrowserPreferences(createBrowsingChoiceStorage(file));
  before.setScope({ deploymentId: "dep", userId: "user" });
  before.lastStartPagePlace = "computer:mac-mini";
  const after = new BrowserPreferences(createBrowsingChoiceStorage(file));
  after.setScope({ deploymentId: "dep", userId: "user" });
  expect(after.lastStartPagePlace).toBe("computer:mac-mini");
  after.setScope({ deploymentId: "dep", userId: "someone-else" });
  expect(after.lastStartPagePlace).toBeNull();
  after.setScope({ deploymentId: "dep", userId: "user" });
  after.lastStartPagePlace = null;
  const again = new BrowserPreferences(createBrowsingChoiceStorage(file));
  again.setScope({ deploymentId: "dep", userId: "user" });
  expect(again.lastStartPagePlace).toBeNull();
});

test("ignores keys that are neither a browsing choice nor a pin", () => {
  let bytes = JSON.stringify({ "opensteer.other.v1:x": "y" });
  const file = {
    exists: true,
    get size() {
      return bytes.length;
    },
    textSync: () => bytes,
    create: vi.fn(),
    writeSync(value: string) {
      bytes = value;
    },
  };
  const storage = createBrowsingChoiceStorage(file);
  expect(storage.keys()).toEqual([]);
  storage.setItem("opensteer.other.v1:z", "w");
  expect(storage.getItem("opensteer.other.v1:z")).toBeNull();
});

test("carries an earlier version's chosen profile over once, and drops its Guest", () => {
  const scope = { deploymentId: "deployment", userId: "alice" };
  const stored = (choice: unknown) => {
    let bytes = JSON.stringify({
      "opensteer.browse-with.v1:deployment:alice": JSON.stringify(choice),
    });
    const storage = createBrowsingChoiceStorage({
      exists: true,
      get size() {
        return bytes.length;
      },
      textSync: () => bytes,
      create: () => undefined,
      writeSync: (value) => {
        bytes = value;
      },
    });
    const preferences = new BrowserPreferences(storage);
    preferences.setScope(scope);
    return { choice: preferences.browserChoice, saved: () => JSON.parse(bytes) as object };
  };
  const work = { kind: "profile", profileId: "work" } as const;
  const kept = stored(work);
  expect(kept.choice).toEqual(work);
  expect(kept.saved()).toEqual({
    "opensteer.browse-with.v2:deployment:alice": JSON.stringify(work),
  });
  // Guest was once written by an ordinary open, so it says nothing of what the person chose.
  const dropped = stored({ kind: "guest" });
  expect(dropped.choice).toBeNull();
  expect(dropped.saved()).toEqual({});
});

test.each(["showSearchSuggestions", "suggestsManager"] as const)(
  "keeps %s off across a restart, even when the phone could not read it at first",
  (choice) => {
    let bytes = "";
    let locked = false;
    const file = {
      exists: true,
      get size() {
        return bytes.length;
      },
      textSync() {
        if (locked) throw new Error("file protection refused the read");
        if (bytes === "") throw new Error("ENOENT: no such file or directory");
        return bytes;
      },
      create: vi.fn(),
      writeSync(value: string) {
        bytes = value;
      },
    };
    const scope = { deploymentId: "dep", userId: "user" } as const;
    const before = new BrowserPreferences(createBrowsingChoiceStorage(file));
    before.setScope(scope);
    expect(before[choice]).toBe(true);
    before[choice] = false;
    locked = true;
    const after = new BrowserPreferences(createBrowsingChoiceStorage(file));
    after.setScope(scope);
    expect(after[choice]).toBe(true);
    locked = false;
    expect(after[choice]).toBe(false);
  },
);

const pin = "opensteer.pinned.v1:dep:alice:";
const trip = "plugin:trip";
const maps = "plugin:maps";
const notes = "plugin:notes";
const otherHome = { "opensteer.pinned.v1:dep2:alice:0": "plugin:mail" };
const otherPerson = { "opensteer.pinned.v1:dep:bob:0": "plugin:files" };

function choicesFile(saved: Record<string, string>) {
  return {
    saved,
    exists: true,
    locked: false,
    get size() {
      return JSON.stringify(this.saved).length;
    },
    textSync() {
      if (this.locked) throw new Error("File protected");
      return JSON.stringify(this.saved);
    },
    create: vi.fn(),
    writeSync(text: string) {
      this.saved = JSON.parse(text);
    },
  };
}

function preferencesFor(file: ReturnType<typeof choicesFile>) {
  const preferences = new BrowserPreferences(createBrowsingChoiceStorage(file));
  preferences.setScope({ deploymentId: "dep", userId: "alice" });
  return preferences;
}

test.each(["only", "except"])(
  "sign-out commits one complete choice file for the %s scope",
  (kind) => {
    const file = choicesFile({
      ...otherHome,
      [pin + 0]: trip,
      [pin + 1]: maps,
      'opensteer.search-suggestions.v1:["dep","alice"]': "false",
      "opensteer.browse-with.v2:dep:alice": '{"kind":"guest"}',
      "opensteer.new-tab-place.v1:dep:alice": "apps",
    });
    const writes = vi.spyOn(file, "writeSync");
    const storage = createBrowsingChoiceStorage(file);
    clearBrowserPreferences(
      storage,
      kind === "only" ? { only: "dep" } : { except: new Set(["dep2"]) },
    );
    // Reopening immediately after the first replacement sees the complete sign-out.
    expect(JSON.parse(writes.mock.calls[0]![0])).toEqual(otherHome);
    expect(writes).toHaveBeenCalledOnce();
    expect(file.saved).toEqual(otherHome);
  },
);

test("favorites added during a blocked read follow the saved list on the next preference write", () => {
  const file = choicesFile({ ...otherHome, ...otherPerson, [pin + 0]: trip, [pin + 1]: maps });
  file.locked = true;
  const prefs = preferencesFor(file);
  prefs.togglePinnedItem(notes);
  prefs.togglePinnedItem("plugin:keep");
  prefs.togglePinnedItem("plugin:keep");
  expect(prefs.pinnedItems).toEqual([notes]);
  file.locked = false;
  prefs.showSearchSuggestions = false;
  expect(preferencesFor(file).pinnedItems).toEqual([trip, maps, notes]);
  expect(prefs.pinnedItems).toEqual([trip, maps, notes]);
  expect(file.saved).toMatchObject({ ...otherHome, ...otherPerson });
});

test("favorites after a blocked read keep their order and do not duplicate a saved item", () => {
  const file = choicesFile({ [pin + 0]: trip, [pin + 1]: maps });
  file.locked = true;
  const prefs = preferencesFor(file);
  prefs.togglePinnedItem(maps);
  prefs.togglePinnedItem(notes);
  file.locked = false;
  expect(prefs.pinnedItems).toEqual([trip, maps, notes]);
  expect(preferencesFor(file).pinnedItems).toEqual([trip, maps, notes]);
});

test("a full list stays intact after an addition during a blocked read", () => {
  const full = Array.from({ length: startPagePinLimit }, (_, i) => "plugin:" + i);
  const file = choicesFile(Object.fromEntries(full.map((item, i) => [pin + i, item])));
  file.locked = true;
  const prefs = preferencesFor(file);
  prefs.togglePinnedItem(notes);
  file.locked = false;
  prefs.showSearchSuggestions = false;
  expect(preferencesFor(file).pinnedItems).toEqual(full);
  expect(prefs.pinnedItems).toEqual(full);
});

test("favorites first read while protected reappear on the next read", () => {
  const file = choicesFile({ [pin + 0]: trip });
  file.locked = true;
  const prefs = preferencesFor(file);
  const locked = prefs.pinnedItems;
  expect(prefs.pinnedItems).toBe(locked);
  file.locked = false;
  expect(prefs.pinnedItems).toEqual([trip]);
  expect(prefs.pinnedItems).toBe(prefs.pinnedItems);
});

test("sign-out clears pending additions with the saved choices in one write", () => {
  const file = choicesFile({ ...otherHome, [pin + 0]: trip, [pin + 1]: maps });
  file.locked = true;
  const prefs = preferencesFor(file);
  prefs.togglePinnedItem(notes);
  const writes = vi.spyOn(file, "writeSync");
  file.locked = false;
  clearBrowserPreferences(prefs.storage!, { only: "dep" });
  expect(writes).toHaveBeenCalledOnce();
  expect(file.saved).toEqual(otherHome);
});

const setting = 'opensteer.search-suggestions.v1:["dep","alice"]';

function nearlyFullFile() {
  const saved: Record<string, string> = { [setting]: "false", ...otherHome };
  // Leave less room than four new app pins, even once the small setting is removed.
  for (let i = 0; i < 240; i++) {
    const key = "opensteer.pinned.v1:home" + Math.floor(i / 12) + ":user:" + (i % 12);
    saved[key] = "site:https://" + i + "." + "a".repeat(205) + ".example";
  }
  const file = choicesFile(saved);
  expect(file.size).toBeLessThan(65_400);
  const room = 65_400 - file.size;
  for (const key of Object.keys(saved).slice(2, 2 + Math.ceil(room / 100))) {
    saved[key] += "b".repeat(Math.min(65_400 - file.size, 100));
  }
  expect(file.size).toBe(65_400);
  return file;
}

test.each(["at sign-out", "before sign-out"])(
  "saves the whole sign-out when another Home's waiting additions exceed the limit %s",
  (when) => {
    const file = nearlyFullFile();
    const kept = { ...file.saved };
    delete kept[setting];
    file.locked = true;
    const prefs = preferencesFor(file);
    prefs.setScope({ deploymentId: "dep2", userId: "alice" });
    const added = Array.from({ length: 4 }, (_, i) => "plugin:" + i + "z".repeat(55));
    for (const item of added) prefs.togglePinnedItem(item);
    file.locked = false;
    if (when === "before sign-out") void prefs.pinnedItems;
    const writes = vi.spyOn(file, "writeSync");
    clearBrowserPreferences(prefs.storage!, { only: "dep" });
    expect(writes).toHaveBeenCalledOnce();
    expect(file.saved).toEqual(kept);
    expect(prefs.pinnedItems).toEqual(["plugin:mail", ...added]);

    // Once space is available, a later save includes the waiting edits.
    clearBrowserPreferences(prefs.storage!, { only: "home0" });
    const reopened = preferencesFor(file);
    reopened.setScope({ deploymentId: "dep2", userId: "alice" });
    expect(reopened.pinnedItems).toEqual(["plugin:mail", ...added]);
    expect(file.saved[setting]).toBeUndefined();
  },
);

test.each([false, true])(
  "keeps the saved profile across a restart while space is limited (another Home signs out: %s)",
  (signOut) => {
    const file = nearlyFullFile();
    const work = { kind: "profile", profileId: "work" };
    file.saved["opensteer.browse-with.v1:dep:alice"] = JSON.stringify(work);
    expect(file.size).toBeLessThan(65_536);
    const prefs = preferencesFor(file);
    prefs.storage!.setItem("opensteer.new-tab-place.v1:dep3:alice", "界".repeat(100));
    expect(prefs.browserChoice).toEqual(work);
    if (signOut) {
      clearBrowserPreferences(prefs.storage!, { only: "dep2" });
      expect(file.saved["opensteer.pinned.v1:dep2:alice:0"]).toBeUndefined();
    }
    expect(preferencesFor(file).browserChoice).toEqual(work);
  },
);
