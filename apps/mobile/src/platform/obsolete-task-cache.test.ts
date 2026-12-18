import { beforeEach, expect, it, vi } from "vitest";
import { dropObsoleteTaskCache } from "./obsolete-task-cache.js";

const store = vi.hoisted(() => ({
  directories: vi.fn(),
  getItemAsync: vi.fn(),
  deleteItemAsync: vi.fn(),
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 6,
}));
vi.mock("expo-file-system", () => ({
  Paths: { cache: "cache", document: "documents" },
  Directory: class {
    exists = true;
    constructor(...path: string[]) {
      this.delete = () => store.directories(path.join("/"));
    }
    delete: () => void;
  },
}));
vi.mock("expo-secure-store", () => store);

const ids = [
  "dep_0192f4a1-1111-4000-8000-000000000001",
  "dep_0192f4a1-4444-4000-8000-000000000004",
];
const options = {
  keychainService: "opensteer.saved-views",
  keychainAccessible: 6,
  requireAuthentication: false,
};
beforeEach(() => {
  vi.clearAllMocks();
  store.getItemAsync.mockResolvedValue(JSON.stringify(ids));
  store.deleteItemAsync.mockResolvedValue(undefined);
});

it("removes the obsolete cache, markers and each indexed key before deleting the index", async () => {
  await dropObsoleteTaskCache("opensteer");
  expect(store.directories.mock.calls).toEqual([
    ["cache/opensteer/saved-views"],
    ["documents/opensteer/saved-view-denials"],
  ]);
  expect(store.getItemAsync).toHaveBeenCalledWith("opensteer.saved-view.owners", options);
  expect(store.deleteItemAsync.mock.calls).toEqual(
    [...ids, "owners"].map((name) => [`opensteer.saved-view.${name}`, options]),
  );
});

it("tries every key despite file errors and keeps the index when a key is locked", async () => {
  store.directories.mockImplementationOnce(() => {
    throw new Error("unavailable");
  });
  store.deleteItemAsync.mockRejectedValueOnce(new Error("locked"));
  await expect(dropObsoleteTaskCache("opensteer")).resolves.toBeUndefined();
  expect(store.deleteItemAsync.mock.calls).toEqual(
    ids.map((name) => [`opensteer.saved-view.${name}`, options]),
  );
});

it.each([null, "bad json", '["owners"]'])(
  "ignores absent or malformed indexes (%s)",
  async (value) => {
    store.getItemAsync.mockResolvedValue(value);
    await expect(dropObsoleteTaskCache("opensteer")).resolves.toBeUndefined();
    expect(store.deleteItemAsync).not.toHaveBeenCalled();
  },
);
