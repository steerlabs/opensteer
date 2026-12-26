import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { CdpParameters } from "@opensteer/browser-core";
import { BrowserRuntimeError } from "@opensteer/browser-runtime-core";
import type { BrowserClientMessage, BrowserRuntimeServerMessage } from "@opensteer/protocol";
import type { FakeSink } from "@opensteer/browser-runtime-core/test-support";
import { browserTestSignal, withBrowserTestSignal } from "./browser-test-lifecycle.js";

export const harnessScript = fileURLToPath(
  new URL("../../../runner/browser-harness/browser-harness.mjs", import.meta.url),
);

export { HarnessRunError } from "@opensteer/browser-runtime-core/test-support/harness-transport";
import {
  startHarnessBridge as startBridge,
  runHarnessExecutable,
  type HarnessBridgeOptions,
} from "@opensteer/browser-runtime-core/test-support/harness-transport";

export function startHarnessBridge(
  request: (
    method: string,
    parameters?: CdpParameters,
    sessionId?: string,
    browserSessionId?: string,
  ) => Promise<unknown>,
  sink?: Pick<FakeSink, "sendServerImplementation">,
  options: HarnessBridgeOptions = {},
) {
  return startBridge(
    request,
    sink
      ? (listener) => {
          const previous = sink.sendServerImplementation;
          sink.sendServerImplementation = async (message) => {
            await previous?.(message);
            listener(message);
          };
          return () => {
            sink.sendServerImplementation = previous;
          };
        }
      : undefined,
    options,
  );
}

export function runHarness(
  url: string,
  sessionId: string,
  targetId: string | undefined,
  program: string,
  options: { readonly timeoutMs?: number; readonly onStderrLine?: (line: string) => void } = {},
) {
  return runHarnessExecutable(url, sessionId, targetId, program, {
    executable: process.execPath,
    args: [harnessScript],
    signal: browserTestSignal(),
    ...options,
  });
}

// An agent only hears that the browser refused. A test that fails on it also says why.
const { toProtocolError } = BrowserRuntimeError.prototype;
const refusalReasons = new WeakMap<object, unknown>();
BrowserRuntimeError.prototype.toProtocolError = function (this: BrowserRuntimeError) {
  const refusal = toProtocolError.call(this);
  refusalReasons.set(refusal, this.cause);
  return refusal;
};

/** Speaks to a session as the Host's broker does for Browser Harness. */
export async function sendAsAgent(
  deliver: (message: BrowserClientMessage) => Promise<void>,
  messages: readonly BrowserRuntimeServerMessage[],
  method: string,
  parameters?: CdpParameters,
  sessionId?: string,
): Promise<unknown> {
  const requestId = randomUUID();
  await withBrowserTestSignal(
    deliver({
      command: {
        method,
        ...(parameters ? { parameters: { ...parameters } } : {}),
        ...(sessionId ? { sessionId } : {}),
      },
      requestId,
      type: "cdp.command",
    }),
  );
  const reply = messages.find(
    (message) =>
      (message.type === "cdp.result" || message.type === "cdp.error") &&
      message.requestId === requestId,
  );
  if (reply?.type === "cdp.error") {
    const cause = refusalReasons.get(reply.error);
    throw Object.assign(new Error(reply.error.message, { cause }), {
      code: reply.error.code,
      reason: reply.error.reason,
    });
  }
  if (reply?.type !== "cdp.result") throw new Error(`${method} was not answered.`);
  return reply.result;
}
