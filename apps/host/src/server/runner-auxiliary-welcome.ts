import { deviceDriverWelcomeFeatures } from "../computer-use/device-drivers.js";
import type { RunnerAuxiliaryStream } from "@opensteer/orchestration";
import {
  RunnerAuxiliaryWelcomeSchema,
  runnerOffersProtectedInputFeature,
  runnerSupportsComputerUse,
  type RunnerAuxiliaryWelcome,
} from "@opensteer/protocol";

/** Optional fields are selected from the authenticated descriptor before the strict welcome is sent. */
export function runnerAuxiliaryWelcome(
  stream: Pick<RunnerAuxiliaryStream, "fence" | "identity" | "streamLeaseExpiresAt">,
  fields: Readonly<Record<string, unknown>> = {},
  passkeys = false,
): RunnerAuxiliaryWelcome {
  const module = stream.fence.module;
  return RunnerAuxiliaryWelcomeSchema.parse({
    ...stream.fence,
    ...fields,
    ...deviceDriverWelcomeFeatures(stream),
    ...(module === "browser" ? { browserWireVersion: 2 } : {}),
    ...(module === "integrations" &&
    stream.identity.modules.integrations?.platform === "darwin" &&
    stream.identity.modules.integrations.macSessionVersion === 1
      ? { macSessionVersion: 1 }
      : {}),
    ...(module === "integrations" &&
    stream.identity.modules.integrations?.platform !== "darwin" &&
    runnerSupportsComputerUse(stream.identity.modules.integrations)
      ? { computerUseDriver: 12 }
      : {}),
    // Never to a Windows or Linux computer, whose desktop has no protected input path.
    ...(module === "integrations" &&
    stream.identity.modules.integrations?.loginText === 1 &&
    runnerOffersProtectedInputFeature(stream.identity.modules.integrations, "loginText")
      ? { loginText: 1 }
      : {}),
    ...(module === "integrations" &&
    stream.identity.modules.integrations?.passwordSignIn === 2 &&
    runnerOffersProtectedInputFeature(stream.identity.modules.integrations, "passwordSignIn")
      ? { passwordSignIn: 2 }
      : {}),
    ...(module === "browser" && stream.identity.modules.browser?.passkeys === 1 && passkeys
      ? { passkeys: 1 }
      : {}),
    ...(module === "messaging" && stream.identity.modules.messaging?.deliveryWake === 1
      ? { deliveryWake: 1 }
      : {}),
    heartbeatIntervalMs: 15_000,
    serverTime: new Date().toISOString(),
    streamLeaseExpiresAt: stream.streamLeaseExpiresAt,
    type: "host.auxiliary.welcome",
  });
}
