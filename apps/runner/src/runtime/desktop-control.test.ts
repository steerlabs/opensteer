import { expect, it, vi } from "vitest";
import {
  holdDesktopRunnerIdle,
  runnerCgroupIdleHeader,
  runnerOnlyLookedHeader,
  startDesktopRunnerControl,
} from "./desktop-control.js";

const uptime = vi.hoisted(() => vi.fn(() => 0));
vi.mock("node:os", async (load) => ({ ...(await load<typeof import("node:os")>()), uptime }));

it("atomically grants an idle hold and releases it if an update is abandoned", async () => {
  let idle = false;
  const control = await startDesktopRunnerControl(() => idle);
  try {
    expect(await holdDesktopRunnerIdle(control.ready)).toBeNull();
    expect(control.held()).toBe(false);
    idle = true;
    const release = await holdDesktopRunnerIdle(control.ready);
    expect(release).not.toBeNull();
    expect(control.held()).toBe(true);
    expect(await holdDesktopRunnerIdle(control.ready)).toBeNull();
    expect(release?.current()).toBe(true);
    await release?.release();
    expect(control.held()).toBe(false);
  } finally {
    control.close();
  }
});

it("observes idle only on opt-in workspaces and rechecks before a hold", async () => {
  let idle = true;
  for (const enabled of [false, true]) {
    const control = await startDesktopRunnerControl(() => idle, true, enabled);
    const post = async () => {
      const response = await fetch("http://127.0.0.1:" + control.ready.port + "/idle", {
        method: "POST",
        headers: { authorization: "Bearer " + control.ready.token },
      });
      return response.status;
    };
    try {
      expect(await post()).toBe(enabled ? 204 : 409);
      expect(control.held()).toBe(false);
      idle = false;
      expect(await post()).toBe(409);
      expect(await holdDesktopRunnerIdle(control.ready)).toBeNull();
      idle = true;
      const hold = await holdDesktopRunnerIdle(control.ready);
      expect(hold).not.toBeNull();
      expect(await post()).toBe(409);
      await hold?.release();
      expect(control.held()).toBe(false);
    } finally {
      control.close();
    }
  }
});

it("says on /idle and /hold when only automation scripts have run", async () => {
  let onlyLooked = false;
  const control = await startDesktopRunnerControl(
    () => true,
    true,
    true,
    undefined,
    () => onlyLooked,
  );
  const looked = async (path: "/idle" | "/hold") =>
    (
      await fetch("http://127.0.0.1:" + control.ready.port + path, {
        method: "POST",
        headers: { authorization: "Bearer " + control.ready.token },
      })
    ).headers.get(runnerOnlyLookedHeader);
  try {
    expect(await looked("/idle")).toBeNull();
    onlyLooked = true;
    expect(await looked("/idle")).toBe("1");
    expect(await looked("/hold")).toBe("1");
  } finally {
    control.close();
  }
});

it("sleeps only under a hold, takes nothing until the wake or a release, and sees the wake or that none came by itself", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance", "Date"] });
  let slept = 0;
  uptime.mockImplementation(() => (performance.now() + slept) / 1000);
  const said: string[] = [];
  const control = await startDesktopRunnerControl(() => true, true, true, undefined, undefined, {
    sleep: async () => void said.push("sleep"),
    wake: (slept) => said.push(slept ? "wake" : "release"),
  });
  const post = async (path: string) =>
    (
      await fetch("http://127.0.0.1:" + control.ready.port + path, {
        method: "POST",
        headers: { authorization: "Bearer " + control.ready.token },
      })
    ).status;
  try {
    expect(await post("/sleep")).toBe(409);
    expect(await post("/hold")).toBe(204);
    expect(await post("/sleep")).toBe(204);
    // Longer than a hold: a hypervisor may take its time.
    vi.advanceTimersByTime(60_000);
    expect(control.held()).toBe(true);
    expect(await post("/idle")).toBe(409);
    expect(await post("/hold")).toBe(409);
    expect(await post("/release")).toBe(204);
    expect(control.held()).toBe(false);
    expect(said).toEqual(["sleep", "release"]);
    // An ordinary release wakes nobody.
    expect(await post("/hold")).toBe(204);
    expect(await post("/release")).toBe(204);
    expect(said).toHaveLength(2);
    expect(await post("/hold")).toBe(204);
    expect(await post("/sleep")).toBe(204);
    // However long the hypervisor takes, and whoever sets the clock meanwhile.
    vi.advanceTimersByTime(14 * 60_000);
    vi.setSystemTime(Date.now() + 60_000);
    vi.advanceTimersByTime(250);
    expect(control.held()).toBe(true);
    expect(said).toHaveLength(3);
    // Back from a real sleep it waits for nobody.
    slept += 60_000;
    vi.advanceTimersByTime(250);
    expect(control.held()).toBe(false);
    expect(said.splice(0)).toEqual(["sleep", "release", "sleep", "wake"]);
    expect(await post("/release")).toBe(204);
    expect(said).toEqual([]);
    // A release right after the wake can come before the Runner has looked.
    expect(await post("/hold")).toBe(204);
    expect(await post("/sleep")).toBe(204);
    slept += 60_000;
    expect(await post("/release")).toBe(204);
    expect(said.splice(0)).toEqual(["sleep", "wake"]);
    // Awake for so long that nobody will come any more, however often somebody asks meanwhile.
    expect(await post("/hold")).toBe(204);
    expect(await post("/sleep")).toBe(204);
    vi.advanceTimersByTime(14 * 60_000);
    expect(await post("/sleep")).toBe(409);
    vi.advanceTimersByTime(60_000 - 250);
    expect(control.held()).toBe(true);
    vi.advanceTimersByTime(250);
    expect(control.held()).toBe(false);
    expect(said).toEqual(["sleep", "release"]);
  } finally {
    control.close();
    vi.useRealTimers();
  }
});

it("answers no to a sleep that was released meanwhile, and leaves a newer hold alone", async () => {
  const leaving: PromiseWithResolvers<void>[] = [];
  const wake = vi.fn();
  const control = await startDesktopRunnerControl(() => true, true, true, undefined, undefined, {
    sleep: () => {
      const left = Promise.withResolvers<void>();
      leaving.push(left);
      return left.promise;
    },
    wake,
  });
  const post = async (path: string) =>
    (
      await fetch("http://127.0.0.1:" + control.ready.port + path, {
        method: "POST",
        headers: { authorization: "Bearer " + control.ready.token },
      })
    ).status;
  const sleep = async () => {
    expect(await post("/hold")).toBe(204);
    return post("/sleep");
  };
  try {
    let first = sleep();
    await vi.waitFor(() => expect(leaving).toHaveLength(1));
    expect(await post("/release")).toBe(204);
    leaving[0]!.resolve();
    expect(await first).toBe(409);
    expect(control.held()).toBe(false);

    first = sleep();
    await vi.waitFor(() => expect(leaving).toHaveLength(2));
    expect(await post("/release")).toBe(204);
    const second = sleep();
    await vi.waitFor(() => expect(leaving).toHaveLength(3));
    leaving[1]!.reject(new Error("no"));
    expect(await first).toBe(409);
    expect(control.held()).toBe(true);
    expect(wake).toHaveBeenCalledTimes(2);
    leaving[2]!.resolve();
    expect(await second).toBe(204);
    expect(control.held()).toBe(true);
  } finally {
    control.close();
  }
});

it("goes on working when it could not leave for a sleep", async () => {
  const wake = vi.fn();
  const control = await startDesktopRunnerControl(() => true, true, true, undefined, undefined, {
    sleep: async () => {
      throw new Error("no");
    },
    wake,
  });
  const post = async (path: string) =>
    (
      await fetch("http://127.0.0.1:" + control.ready.port + path, {
        method: "POST",
        headers: { authorization: "Bearer " + control.ready.token },
      })
    ).status;
  try {
    expect(await post("/hold")).toBe(204);
    expect(await post("/sleep")).toBe(409);
    expect(control.held()).toBe(false);
    // Nothing slept, so nothing of what was before is forgotten.
    expect(wake).toHaveBeenCalledExactlyOnceWith(false);
  } finally {
    control.close();
  }
});

it("emits the runner cgroup idle header on /idle and /hold only when cgroupIdle returns true", async () => {
  let cgroupIdle = false;
  const control = await startDesktopRunnerControl(
    () => true,
    true,
    true,
    () => cgroupIdle,
  );
  const post = (path: "/idle" | "/hold" | "/release") =>
    fetch("http://127.0.0.1:" + control.ready.port + path, {
      method: "POST",
      headers: { authorization: "Bearer " + control.ready.token },
    });
  try {
    let response = await post("/idle");
    expect(response.status).toBe(204);
    expect(response.headers.get(runnerCgroupIdleHeader)).toBeNull();

    cgroupIdle = true;
    response = await post("/idle");
    expect(response.status).toBe(204);
    expect(response.headers.get(runnerCgroupIdleHeader)).toBe("1");

    response = await post("/hold");
    expect(response.status).toBe(204);
    expect(response.headers.get(runnerCgroupIdleHeader)).toBe("1");
    await post("/release");

    cgroupIdle = false;
    response = await post("/hold");
    expect(response.status).toBe(204);
    expect(response.headers.get(runnerCgroupIdleHeader)).toBeNull();
    await post("/release");
  } finally {
    control.close();
  }
});

it("closes admission for the whole exchange, even if the caller loses the answer", async () => {
  let ready = false;
  let clean = false;
  const update = vi.fn();
  const control = await startDesktopRunnerControl(
    () => false, // A workspace can exchange between turns long before it may sleep.
    true,
    true,
    () => clean,
    undefined,
    { sleep: async () => {}, wake: vi.fn(), canUpdate: () => ready, update },
  );
  const post = async (action: string) =>
    (
      await fetch(`http://127.0.0.1:${control.ready.port}/${action}`, {
        method: "POST",
        headers: { authorization: "Bearer " + control.ready.token },
      })
    ).status;
  try {
    expect(await post("update")).toBe(409);
    ready = true;
    expect(await post("update")).toBe(409);
    expect(control.held()).toBe(false);
    clean = true;
    expect(await post("update")).toBe(204);
    expect(control.held()).toBe(true);
    expect(await post("release")).toBe(409);
    expect(await post("sleep")).toBe(409);
    expect(await post("update")).toBe(409);
    expect(control.held()).toBe(true);
    expect(update).toHaveBeenCalledOnce();
  } finally {
    control.close();
  }
});

it("reserves a busy exchange for a connected Runner that can make a planned stop", async () => {
  let connected = false;
  const update = vi.fn();
  const control = await startDesktopRunnerControl(
    () => false,
    true,
    true,
    () => false,
    undefined,
    {
      sleep: async () => {},
      wake: vi.fn(),
      canUpdate: () => false,
      canRestartForUpdate: () => connected,
      update,
    },
  );
  const post = async (action: string) =>
    (
      await fetch(`http://127.0.0.1:${control.ready.port}/${action}`, {
        method: "POST",
        headers: { authorization: "Bearer " + control.ready.token },
      })
    ).status;
  try {
    expect(await post("restart-for-update")).toBe(409);
    connected = true;
    expect(await post("update")).toBe(409);
    expect(control.held()).toBe(false);
    expect(await post("restart-for-update")).toBe(204);
    expect(control.held()).toBe(true);
    expect(await post("release")).toBe(409);
    expect(await post("restart-for-update")).toBe(409);
    expect(update).toHaveBeenCalledOnce();
  } finally {
    control.close();
  }
});
