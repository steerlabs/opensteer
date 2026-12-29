import { expect, test, vi } from "vitest";
import { BrowserPreferences } from "@opensteer/client/host";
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
