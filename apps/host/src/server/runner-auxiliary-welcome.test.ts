import { RunnerAuxiliaryWelcomeSchema } from "@opensteer/protocol";
import { expect, it } from "vitest";
import { runnerAuxiliaryWelcome } from "./runner-auxiliary-welcome.js";

const fence = {
  auxiliaryStreamId: "rax_11111111-1111-4111-8111-111111111111",
  bootId: "rbt_11111111-1111-4111-8111-111111111111",
  connectionGeneration: 1,
  connectionId: "rcn_11111111-1111-4111-8111-111111111111",
  connectionLeaseId: "rls_11111111-1111-4111-8111-111111111111",
  runnerId: "rnr_11111111-1111-4111-8111-111111111111",
};

const welcome = (module: "browser" | "messaging", messaging?: { readonly deliveryWake?: 1 }) =>
  runnerAuxiliaryWelcome({
    fence: { ...fence, module },
    identity: { modules: messaging ? { messaging } : {} },
    streamLeaseExpiresAt: "2026-12-24T12:00:00.000Z",
  } as never);

it("confirms delivery wakes only on the messaging stream of a computer that offers them", () => {
  expect(welcome("messaging", { deliveryWake: 1 }).deliveryWake).toBe(1);
  // An older computer reads its welcome strictly: it is never sent a field it does not know.
  expect(welcome("messaging", {})).not.toHaveProperty("deliveryWake");
  expect(welcome("browser", { deliveryWake: 1 })).not.toHaveProperty("deliveryWake");
  expect(
    RunnerAuxiliaryWelcomeSchema.safeParse({ ...welcome("browser"), deliveryWake: 1 }).success,
  ).toBe(false);
});
