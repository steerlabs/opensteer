import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SilentHomeWatch } from "./silent-home-watch.js";

const deploymentId = "dep_moved";
const minutes = (count: number) => vi.advanceTimersByTimeAsync(count * 60_000);

describe("an open window whose Opensteer went silent", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  function watch(kept = true) {
    const look = vi.fn(async (): Promise<void> => undefined);
    const state = { account: "ada" as string | null };
    const watching = new SilentHomeWatch({
      account: () => state.account,
      kept: async () => kept,
      look,
    });
    const socket = (type: "opened" | "closed", connectionId = "window") =>
      watching.observe({ type, connectionId, deploymentId });
    return { look, socket, state, watching };
  }

  it("has the account's list read once the account has waited long enough, until it answers", async () => {
    const { look, socket } = watch();
    socket("opened");
    socket("opened", "second window");
    socket("closed");
    await minutes(120);
    expect(look).not.toHaveBeenCalled();
    socket("closed", "second window");
    await minutes(62);
    expect(look).not.toHaveBeenCalled();
    await minutes(1);
    expect(look).toHaveBeenCalledTimes(1);
    look.mockRejectedValueOnce(new Error("No network"));
    await minutes(10);
    expect(look).toHaveBeenCalledTimes(3);
    socket("opened");
    await minutes(120);
    expect(look).toHaveBeenCalledTimes(3);
  });

  it("does nothing on a Mac that kept nothing, or for a connection that never opened", async () => {
    const other = watch(false);
    other.socket("opened");
    other.socket("closed");
    const never = watch();
    never.socket("closed");
    await minutes(300);
    expect(other.look).not.toHaveBeenCalled();
    expect(never.look).not.toHaveBeenCalled();
  });

  it.each([null, "grace"])(
    "ends once %s is signed in instead, and never asks for them",
    async (next) => {
      const { look, socket, state } = watch();
      socket("opened");
      // Signing out closes the connection itself, and may do so before or after the account is gone.
      socket("closed");
      state.account = next;
      await minutes(300);
      state.account = "ada";
      await minutes(300);
      expect(look).not.toHaveBeenCalled();
    },
  );

  it("starts one round only when the connection comes and goes during a look", async () => {
    const { look, socket } = watch();
    let answer = () => {};
    look.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    socket("opened");
    socket("closed");
    await minutes(63);
    socket("opened");
    socket("closed");
    answer();
    await minutes(62);
    expect(look).toHaveBeenCalledTimes(1);
    await minutes(1);
    expect(look).toHaveBeenCalledTimes(2);
  });

  it("ends with the app", async () => {
    const { look, socket, watching } = watch();
    socket("opened");
    socket("closed");
    watching.dispose();
    await minutes(300);
    expect(look).not.toHaveBeenCalled();
  });
});
