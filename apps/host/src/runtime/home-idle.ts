import { randomUUID } from "node:crypto";

type Ports = {
  deadline(): Promise<number | null | false>;
  mark?(): Promise<void>;
  close(): Promise<unknown>;
  reopen(): void;
  renew(): Promise<boolean | "signed-out">;
  ready(): boolean;
  resumeWork(): Promise<void>;
  ask(kind: string, token: string, due?: number | null): Promise<{ phase: string; token: string }>;
  elapsed?(): number;
  pause(): Promise<void>;
};

/** Only one caller. Once closed, even an ambiguous confirmation must go through recovery. */
export async function idleCycle(p: Ports) {
  const due = await p.deadline();
  if (due === false || (due !== null && due <= Date.now() + 600000)) return;
  await p.mark?.();
  const token = randomUUID();
  const arm = await p.ask("arm", token, due);
  if (arm.phase !== "armed" || arm.token !== token) return;
  // A running Home must be reachable even when a request never settles. Monotonic time
  // can stop while suspended. The limits count time the Home can actually run.
  let action = "cancel";
  let expired = false;
  try {
    const started = performance.now();
    const elapsed = () => p.elapsed?.() ?? performance.now() - started;
    let heard = 0;
    const bounded = async <T>(call: () => Promise<T>) => {
      const left = Math.min(120000, heard + 30000) - elapsed();
      if (left <= 0) {
        expired = true;
        throw Error("Home closed too long");
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          call(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              expired = true;
              reject(Error("Home closed too long"));
            }, left);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    };
    await bounded(p.close);
    const quiet = async () => {
      const last = await bounded(p.deadline);
      return (
        last === null ||
        (last !== false && due !== null && last >= due && last > Date.now() + 600000)
      );
    };
    try {
      if (await quiet()) {
        action = "poll";
        await bounded(() => p.ask("confirm", token));
        heard = elapsed();
      }
    } catch {
      // A lost confirmation may have been accepted. Poll its token.
    }
    while (!expired) {
      try {
        const state = await bounded(() => p.ask(action, token));
        heard = elapsed();
        if (state.token !== token || state.phase === "open" || state.phase === "wake") break;
        if (state.phase === "armed" || (action === "poll" && !(await quiet()))) action = "cancel";
      } catch {
        action = "cancel";
      }
      if (!expired) await bounded(p.pause);
    }
  } catch {
    expired = true;
  }
  p.reopen();
  // The caller retains this step across lost replies. No second sleep until grant and
  // readiness, and never tie the timer wake to a successful acknowledgement.
  let renewed = false;
  return async () => {
    if (!renewed) {
      const grant = await p.renew();
      if (!grant) return false;
      if (grant === true) await p.resumeWork();
      renewed = true;
    }
    if (!p.ready()) return false;
    const state = await p.ask(expired ? "reopened" : "ready", token);
    return state.token !== token || state.phase === "open";
  };
}

export function idleStatus(reasons: string[]) {
  if (!reasons.length) return "";
  const explain = reasons.some((reason) =>
    [
      "alarm",
      "connected agent",
      "webhook",
      "watch",
      "active watch",
      "slack",
      "imessage",
      "channel",
    ].includes(reason),
  );
  return (
    "awake because of: " +
    [...new Set(reasons)].join(", ") +
    "\n" +
    (explain ? "A connected service or frequent tasks can keep Opensteer awake all month.\n" : "")
  );
}

// A running Host can renew locally after two minutes. The Account may still be
// fencing a lost suspend. Retain the startup marker until it accepts readiness.
export async function recoverHome({
  ask,
  pause,
  renew,
  ready,
  wake,
  clock = () => performance.now(),
}: Pick<Ports, "ask" | "pause" | "renew" | "ready"> & { wake(): void; clock?(): number }) {
  const current = await ask("poll", randomUUID());
  if (current.phase === "open") return;
  const started = clock();
  while (clock() - started < 120000 && (await ask("cancel", current.token)).phase === "sleep")
    await pause();
  while (!(await renew())) await pause();
  wake();
  for (;;) {
    while (!ready()) await pause();
    const reply = await ask(clock() - started >= 120000 ? "reopened" : "ready", current.token);
    if (reply.token !== current.token || reply.phase === "open") return;
    await pause();
  }
}
