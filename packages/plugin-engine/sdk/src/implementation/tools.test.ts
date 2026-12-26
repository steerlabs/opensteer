import { Cause, Effect, Exit } from "effect";
import { expect, it } from "vitest";
import { AppId, VersionId, ToolName } from "../contracts/shared.ts";
import { defectMayHaveWritten } from "./tools.ts";

const identity = {
  app: AppId.make("app_notes"),
  version: VersionId.make("dpl_notes"),
  tool: ToolName.make("create"),
};
const broken = new Error("The observer broke");

async function ended(call: Effect.Effect<never>, entered: boolean, read: boolean) {
  const exit = await Effect.runPromiseExit(
    call.pipe(defectMayHaveWritten(identity, () => entered, Effect.succeed(read))),
  );
  if (Exit.isSuccess(exit)) throw new Error("It cannot succeed");
  return exit.cause;
}

it("says a call may have written when its handling broke after the app had it", async () => {
  const cause = await ended(Effect.die(broken), true, false);
  expect(Cause.squash(cause)).toMatchObject({ _tag: "ToolCallFailed", mayHaveWritten: true });
});

it.each([
  { entered: false, read: false },
  { entered: true, read: true },
])("leaves the defect itself when nothing can have been written: %o", async ({ entered, read }) => {
  expect(Cause.squash(await ended(Effect.die(broken), entered, read))).toBe(broken);
});

it("leaves an interruption as one", async () => {
  expect(Cause.hasInterrupts(await ended(Effect.interrupt, true, false))).toBe(true);
});
