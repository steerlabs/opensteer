import { NormalizedChannelEventSchema } from "@opensteer/channel-core";
import { expect, it } from "vitest";
import { chatMessageText, isChatStopWord } from "./bridge-ingress.js";

const message = (text: string) =>
  NormalizedChannelEventSchema.shape.content.parse([{ text, type: "text" }]);
const textOf = (text: string) =>
  chatMessageText({ content: message(text) } as Parameters<typeof chatMessageText>[0]);

it("keeps the indentation of the first line, as of every other", () => {
  expect(textOf("    if ready:\n        go()\n")).toBe("    if ready:\n        go()");
});

it("leaves out empty lines before the message and white space after it", () => {
  expect(textOf(" \n\n  first\nsecond \n\n")).toBe("  first\nsecond");
  expect(textOf("   ")).toBe("");
});

it("recognizes stop from the written words alone even when a file is attached", () => {
  const withFile = (text: string) =>
    ({
      content: NormalizedChannelEventSchema.shape.content.parse([
        { text, type: "text" },
        { artifactId: "F1", mediaType: "image/png", name: "screen.png", type: "artifact" },
      ]),
    }) as Parameters<typeof isChatStopWord>[0];

  expect(isChatStopWord(withFile("stop"))).toBe(true);
  expect(isChatStopWord(withFile("  Stop! "))).toBe(true);
  expect(isChatStopWord(withFile("stop and look at this"))).toBe(false);
  expect(
    isChatStopWord({
      content: NormalizedChannelEventSchema.shape.content.parse([
        { artifactId: "F2", mediaType: "application/pdf", name: "report.pdf", type: "artifact" },
      ]),
    } as Parameters<typeof isChatStopWord>[0]),
  ).toBe(false);
});
