import type { QuitQuestion } from "../app/quit-question.js";
import type { ShutdownLog } from "../app/desktop-shutdown.js";

/** Later than a keychain that simply answers, sooner than a person decides nothing is happening. */
const noticeAfterMs = 3_000;

/**
 * Startup's one wait for the operating system's key, without which no secret here can be read:
 * the sign-in, the local Home's own or a browser profile's. It ends when the system answers and
 * never sooner. A person may be reading the system's prompt, or the keychain service may be busy;
 * a time limit would turn that lateness into a refusal the whole app then starts with. Time only
 * decides when to say what Opensteer is waiting for, and offer to quit instead.
 */
export async function waitForProtectedStorage(options: {
  readonly available: () => Promise<boolean>;
  readonly ask: (question: QuitQuestion, signal: AbortSignal) => Promise<boolean>;
  /** Whether the person is watching. One that began out of sight can come into it at any time. */
  readonly inSight: () => boolean;
  readonly quit: () => void;
  readonly log: ShutdownLog;
  readonly process: Pick<NodeJS.Process, "kill" | "off" | "once" | "pid" | "platform">;
  /** The app's own helper processes, such as the one behind the question's window. */
  readonly helpers: () => readonly number[];
  readonly signal: AbortSignal;
}): Promise<boolean> {
  const started = performance.now();
  const answered = new AbortController();
  // Chromium's own exit waits for the read it started, and nothing can cancel that: quitting now
  // would leave a process with no window until macOS answers. Nothing else has started yet but
  // Chromium's helpers, and one whose app is killed can stay behind.
  const leave = () => {
    try {
      for (const pid of options.helpers()) {
        try {
          options.process.kill(pid, "SIGKILL");
        } catch {
          // That helper is gone already.
        }
      }
    } finally {
      options.process.kill(options.process.pid, "SIGKILL");
    }
  };
  options.process.once("exit", leave);
  let said = false;
  const notice = setInterval(() => {
    if (!said) options.log("desktop.protected-storage.waiting", {});
    said = true;
    if (!options.inSight()) return;
    clearInterval(notice);
    options
      .ask(
        waitingQuestion(options.process.platform),
        AbortSignal.any([answered.signal, options.signal]),
      )
      .then((quit) => {
        if (quit) options.quit();
      })
      // The key arrived, or the app is quitting: the question went away unanswered.
      .catch(() => undefined);
  }, noticeAfterMs);
  try {
    const available = await options.available();
    options.log("desktop.protected-storage.answered", {
      available,
      elapsedMs: Math.round(performance.now() - started),
    });
    return available;
  } finally {
    options.process.off("exit", leave);
    clearInterval(notice);
    answered.abort();
  }
}

function waitingQuestion(platform: NodeJS.Platform): QuitQuestion {
  const [store, choice] =
    platform === "darwin"
      ? ["your Mac’s keychain", " and choose Always Allow"]
      : ["this computer’s keyring", ""];
  return {
    message: `Waiting for ${store}`,
    detail: `Opensteer opens by itself as soon as it answers. If you’re asked for your password, enter it${choice}.`,
    cancel: "Keep Waiting",
  };
}
