import { withoutUrlSecrets } from "@opensteer/plugin-engine-utils/url-policy";
import { limits, type Compiled } from "../protocol.ts";

let busy = false;
export async function runBuild(
  build: (signal: AbortSignal) => Promise<Compiled>,
  waitUntil: (work: Promise<unknown>) => void,
): Promise<Compiled> {
  if (busy) return { ok: false, error: "Another plugin is building. Retry when it finishes." };
  busy = true;
  const controller = new AbortController();
  const work = build(controller.signal);
  // Returning the timeout response must neither free the slot early nor
  // cancel the continuation that frees it after an uncancellable build.
  const release = () => {
    busy = false;
  };
  waitUntil(work.then(release, release));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const error = new Error("Build exceeded 180 seconds.");
          reject(error);
          controller.abort(error);
        }, limits.compileMs);
      }),
    ]);
  } catch (error) {
    return {
      ok: false,
      error: withoutUrlSecrets(error instanceof Error ? error.message : String(error)).slice(
        0,
        4000,
      ),
    };
  } finally {
    clearTimeout(timer);
  }
}
