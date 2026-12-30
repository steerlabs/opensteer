import { RunnerBrowserModuleSchema } from "@opensteer/protocol";
import { expect, it } from "vitest";
import { relayedBrowserModule } from "./relayed-browser-module.js";

it("asks the Home for its own addresses and for whom each page acts, as a Runner's browser does", () => {
  const module = relayedBrowserModule({
    capabilities: { wireVersion: 2 },
    headless: true,
    passkeys: undefined,
    runtimeId: "browser-main",
  });
  // Advertises the same browser module fields as a Runner.
  expect(module).toMatchObject({ actorClaim: 1, ownPages: 1 });
  expect(RunnerBrowserModuleSchema.parse(module)).toMatchObject(module);
});
