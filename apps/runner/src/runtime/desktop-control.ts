import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { uptime } from "node:os";
import { z } from "zod";

/**
 * Set on `/idle` and `/hold` 204 responses when the Runner positively verified
 * that its entire Linux service cgroup contains only the Runner itself and its
 * own clean parked warm/shared engines (no active runs, detached orphans, app
 * servers, or stray processes).
 */
export const runnerCgroupIdleHeader = "x-opensteer-runner-cgroup-idle";

/**
 * Set on the same answers when automation scripts are all this Runner has run since the wake, as
 * after a scheduled look that found nothing: the computer may sleep again sooner.
 */
export const runnerOnlyLookedHeader = "x-opensteer-runner-only-looked";

const holdBackgroundHeader = "x-opensteer-runner-hold-background";
/** `refused` is `any` for a computer whose main computer refuses this version. */
export type HoldBackground = "none" | "quiet" | "any" | "refused";

export const DesktopRunnerReadySchema = z.strictObject({
  port: z.number().int().min(1).max(65535),
  token: z.uuid(),
  earlierBootsContained: z.boolean(),
});
export type DesktopRunnerReady = z.infer<typeof DesktopRunnerReadySchema>;

// Covers the desktop’s final activity read and its 30-second shutdown deadline.
const holdMs = 40_000;
// So long after it was asked to sleep, a Runner that saw no sleep and heard no release works again.
// The clock this counts on stands still while the computer sleeps.
const sleeplessMs = 15 * 60_000;
/**
 * Grows by as long as the computer slept: this process's own clock stands still meanwhile, the one
 * that counts since the computer's start does not. A machine that was frozen from outside may show
 * nothing here. Then only a release or `sleeplessMs` ends the sleep.
 */
const slept = () => uptime() * 1000 - performance.now();

export async function startDesktopRunnerControl(
  idle: (allowBackground?: HoldBackground) => boolean,
  earlierBootsContained = true,
  allowIdleCheck = false,
  cgroupIdle?: () => boolean,
  onlyLooked?: () => boolean,
  /** Leaves the Home for a sleep of the whole computer, with this Runner in its memory, and returns. */
  power?: {
    readonly sleep: () => Promise<void>;
    /** `slept` only when the computer was seen to have slept, not when the sleep came to nothing. */
    readonly wake: (slept: boolean) => void;
    readonly canUpdate?: () => boolean;
    readonly canRestartForUpdate?: () => boolean;
    readonly update?: () => void;
  },
) {
  const token = randomUUID();
  let until = 0;
  let sleeping: NodeJS.Timeout | undefined;
  let before = 0;
  const hasSlept = () => slept() - before > 2_000;
  const release = () => {
    until = 0;
    if (!sleeping) return;
    clearInterval(sleeping);
    sleeping = undefined;
    power?.wake(hasSlept());
  };
  const held = () => sleeping !== undefined || performance.now() < until;
  const idleHeaders = () => ({
    ...(cgroupIdle?.() === true ? { [runnerCgroupIdleHeader]: "1" } : {}),
    ...(onlyLooked?.() === true ? { [runnerOnlyLookedHeader]: "1" } : {}),
  });
  const server = createServer((request, response) => {
    if (request.headers.authorization !== `Bearer ${token}` || request.method !== "POST") {
      response.writeHead(403).end();
      return;
    }
    // A replacement loses this process's memory. Check the work and service tree,
    // close admission and begin the planned stop in one turn. There is no lease
    // to expire and no delayed signal that could reach the next Runner.
    if (until === Infinity) {
      response.writeHead(409).end();
      return;
    }
    // Only the guest knows how long this verified release has waited. It
    // explicitly requests a planned restart when the quiet period runs out.
    const restart = request.url === "/restart-for-update";
    if (request.url === "/update" || restart) {
      if (
        !held() &&
        !sleeping &&
        earlierBootsContained &&
        power?.update &&
        (restart ? power.canRestartForUpdate?.() : power.canUpdate?.() && cgroupIdle?.())
      ) {
        until = Infinity;
        response.writeHead(204).end();
        power.update();
      } else {
        response.writeHead(409).end();
      }
      return;
    }
    // An idle observation must never block work. A workspace must still
    // acquire a fresh hold before committing to a power transition.
    if (allowIdleCheck && request.url === "/idle") {
      if (!held() && idle()) {
        response.writeHead(204, idleHeaders()).end();
      } else {
        response.writeHead(409).end();
      }
      return;
    }
    if (request.url === "/release") {
      release();
      response.writeHead(204).end();
      return;
    }
    // Only under a hold: nothing runs here, and nothing new is taken until the wake. Asking again
    // never makes that longer.
    if (power && request.url === "/sleep" && held() && !sleeping) {
      before = slept();
      const since = performance.now();
      // Whoever asked for the sleep releases it, also when none came: how long a hypervisor takes
      // to freeze a computer nobody can say. After the wake it asks the Account first, on a network
      // that is only coming back, so the Runner sees by itself that it slept.
      const attempt = setInterval(() => {
        if (hasSlept() || performance.now() - since >= sleeplessMs) release();
      }, 250);
      attempt.unref();
      sleeping = attempt;
      // One that was released meanwhile has no say any more, also not over a newer hold.
      void power.sleep().then(
        () => response.writeHead(sleeping === attempt ? 204 : 409).end(),
        () => {
          if (sleeping === attempt) release();
          response.writeHead(409).end();
        },
      );
      return;
    }
    const allow = request.headers[holdBackgroundHeader];
    const allowBackground: HoldBackground =
      allow === "any" || allow === "quiet" || allow === "refused" ? allow : "none";
    if (request.url !== "/hold" || held() || !idle(allowBackground)) {
      response.writeHead(409).end();
      return;
    }
    until = performance.now() + holdMs;
    response.writeHead(204, idleHeaders()).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing Runner control address");
  server.unref();
  return {
    ready: { port: address.port, token, earlierBootsContained },
    held,
    close: () => {
      clearInterval(sleeping);
      server.close();
      server.closeAllConnections();
    },
  };
}

export async function holdDesktopRunnerIdle(
  ready: DesktopRunnerReady,
  allowBackground: HoldBackground = "none",
): Promise<{ current(): boolean; release(): Promise<void> } | null> {
  const until = performance.now() + holdMs;
  const ask = (path: "/hold" | "/release") =>
    fetch(`http://127.0.0.1:${ready.port}${path}`, {
      headers: {
        authorization: `Bearer ${ready.token}`,
        ...(path === "/hold" && allowBackground !== "none"
          ? { [holdBackgroundHeader]: allowBackground }
          : {}),
      },
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(1_000),
    });
  const response = await ask("/hold").catch(() => null);
  if (response?.status !== 204) return null;
  return {
    current: () => performance.now() < until,
    release: async () => {
      if (performance.now() < until) await ask("/release").catch(() => undefined);
    },
  };
}
