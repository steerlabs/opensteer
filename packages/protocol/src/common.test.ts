import { expect, it } from "vitest";
import { errorOrigin, RealtimeFrameDiagnosticSchema } from "./common.js";

const imitations = [
  "unexpected value",
  "at home tomorrow",
  "    at secretPlan (notes.js:1:2)",
  "    at secretPlan (app://opensteer/assets/app-DQlB0Nxi.js:1:2)",
  "    at app://opensteer/assets/os_secret_PRIVATE-DQlB0Nxi.js:3:4",
].join("\n");
const stack = [
  "    at apply (app://opensteer/assets/app-DQlB0Nxi.js:12:3456)",
  "    at async https://home.example/assets/media-viewer.worker-C8WB-QOh.js:7:8",
  "    at secretCallback (<anonymous>)",
  "    at open (app://opensteer/private/notes.js:1:1)",
].join("\n");

it("keeps no line of an error's words, however much it looks like the stack", () => {
  const error = new TypeError(imitations);
  // As V8 made it: the words come first, and nothing of this test is one of our bundles.
  expect(error.stack).toContain("at home tomorrow");
  expect(errorOrigin(error)).toEqual({ errorFrames: [], errorName: "TypeError" });

  error.stack = `TypeError: ${imitations}\n${stack}`;
  expect(errorOrigin(error)).toEqual({
    errorFrames: ["app-DQlB0Nxi.js:12:3456", "media-viewer.worker-C8WB-QOh.js:7:8"],
    errorName: "TypeError",
  });
});

it("keeps nothing of a stack whose words are not the error's, nor a name that is not one", () => {
  const error = new Error("other words");
  error.stack = `Error: ${imitations}\n${stack}`;
  error.name = "os_secret PRIVATE";
  expect(errorOrigin(error)).toEqual({ errorFrames: [], errorName: "Error" });
  expect(errorOrigin(imitations)).toEqual({ errorFrames: [], errorName: "Error" });
});

it("refuses a report with anything but a place in a bundle", () => {
  const record = {
    apiEpoch: 1,
    bytes: 1,
    category: "apply",
    envelopeType: "unknown",
    event: "host.realtime.frame-rejected",
    issuePaths: [],
  };
  const admits = (frame: string) =>
    RealtimeFrameDiagnosticSchema.safeParse({ ...record, errorFrames: [frame] }).success;
  expect(admits("app-DQlB0Nxi.js:1:2")).toBe(true);
  for (const line of [...imitations.split("\n"), "app-DQlB0Nxi.js:1:2 and more"])
    expect(admits(line), line).toBe(false);
});
