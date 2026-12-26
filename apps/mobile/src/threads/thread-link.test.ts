import { beforeEach, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({
  alert: vi.fn(),
  copy: vi.fn(async (_text: string) => true),
}));
vi.mock("react-native", () => ({ Alert: { alert: native.alert } }));
vi.mock("expo-clipboard", () => ({ setStringAsync: native.copy }));
vi.mock("expo-haptics", () => ({ selectionAsync: async () => undefined }));

const { copyThreadLink } = await import("./thread-link.js");
const deployment = "dep_00000000-0000-4000-8000-000000000001";
const task = "thr_00000000-0000-4000-8000-000000000001";
beforeEach(() => {
  native.alert.mockReset();
  native.copy.mockClear();
});

it("copies a link that opens this task", async () => {
  await copyThreadLink(deployment, task);
  expect(native.copy).toHaveBeenCalledExactlyOnceWith(
    expect.stringMatching(new RegExp(`/deployments/${deployment}/threads/${task}$`)),
  );
  expect(native.alert).not.toHaveBeenCalled();
});

it("says so when there is nothing to copy, or the clipboard refuses", async () => {
  await copyThreadLink(null, task);
  expect(native.copy).not.toHaveBeenCalled();
  native.copy.mockRejectedValueOnce(new Error("refused"));
  await copyThreadLink(deployment, task);
  expect(native.alert).toHaveBeenCalledTimes(2);
});
