import test from "node:test";
import assert from "node:assert/strict";
import { idleCycle } from "./home-idle.ts";
function setup() {
  const log = [];
  let phase = "open";
  const ports = {
    deadline: async () => null,
    close: async () => log.push("close"),
    reopen: async () => log.push("renew, connect, timers"),
    ask: async (kind, token) => {
      log.push(kind);
      phase = { arm: "armed", confirm: "sleep", poll: "wake", cancel: "wake", ready: "open" }[kind];
      return { phase, token };
    },
    renew: async () => true,
    ready: () => true,
    resumeWork: async () => {},
    pause: async () => {},
  };
  return { log, ports };
}
test("unknown and near work cannot close a line", async () => {
  for (const due of [false, Date.now() + 599000]) {
    const { ports, log } = setup();
    ports.deadline = async () => due;
    await (
      await idleCycle(ports)
    )?.();
    assert.deepEqual(log, []);
  }
});
test("a new arrival in the last look cancels before suspend", async () => {
  const { ports, log } = setup();
  ports.close = async () => {
    ports.deadline = async () => false;
  };
  await (
    await idleCycle(ports)
  )?.();
  assert.deepEqual(log, ["arm", "cancel", "renew, connect, timers", "ready"]);
});
test("lost confirmation is resolved before new work", async () => {
  const { ports, log } = setup();
  const ask = ports.ask;
  ports.ask = async (k, t) => {
    const result = await ask(k, t);
    if (k === "confirm") throw Error("lost");
    return result;
  };
  await (
    await idleCycle(ports)
  )?.();
  assert.deepEqual(log, ["arm", "close", "confirm", "poll", "renew, connect, timers", "ready"]);
});
test("work arriving while Google is still deciding cancels the hold", async () => {
  const { ports, log } = setup();
  const ask = ports.ask;
  ports.ask = async (kind, token) => {
    if (kind === "poll") {
      ports.deadline = async () => false;
      log.push(kind);
      return { phase: "sleep", token };
    }
    return ask(kind, token);
  };
  await (
    await idleCycle(ports)
  )?.();
  assert.deepEqual(log, [
    "arm",
    "close",
    "confirm",
    "poll",
    "cancel",
    "renew, connect, timers",
    "ready",
  ]);
});

test("reopens at 120 seconds even without the controller", async () => {
  const { ports, log } = setup();
  const original = ports.ask;
  ports.ask = async (k, t, d) =>
    k === "poll" || k === "cancel" ? { phase: "sleep", token: t } : original(k, t, d);
  let ticks = 0;
  ports.elapsed = () => ticks * 60000;
  ports.pause = async () => {
    if (++ticks > 2) throw Error("still waiting");
  };
  await (
    await idleCycle(ports)
  )?.();
  assert.ok(log.includes("renew, connect, timers"));
});

test("Home status explains what can keep it awake all month", async () => {
  const { idleStatus } = await import("./home-idle.ts");
  assert.equal(idleStatus([]), "");
  assert.equal(idleStatus(["window", "window"]), "awake because of: window\n");
  assert.match(idleStatus(["connected agent"]), /connected service/);
  assert.match(idleStatus(["alarm"]), /frequent tasks/);
});

test("restart retains recovery after a lost suspend until Fleet clears dispatch", async () => {
  const { recoverHome } = await import("./home-idle.ts");
  let now = 0,
    acknowledged = false;
  await recoverHome({
    clock: () => now,
    renew: async () => true,
    ready: () => true,
    wake: () => {},
    pause: async () => {
      now += 1000;
      assert.ok(now <= 152000);
    },
    ask: async (kind, token) => {
      if (kind === "reopened" && now > 150000) {
        assert.equal(token, "original");
        acknowledged = true;
      }
      return { token: "original", phase: acknowledged ? "open" : "sleep" };
    },
  });
  assert.ok(acknowledged);
});
