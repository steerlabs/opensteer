import type { NormalizedChannelEvent } from "@opensteer/channel-core";
import { describe, expect, it, vi } from "vitest";
import { normalizeSlackEvent } from "./events.js";

const botUserId = "U0BOT";

describe("normalizeSlackEvent pasted code and entities", () => {
  it("preserves indentation, tabs, alignment, and decodes Slack HTML entities", async () => {
    const python = [
      "def check(a, b):",
      "    if a &lt; b &amp;&amp; b &gt; 0:",
      "        return a &amp; b",
    ].join("\n");

    const dm = await normalize({
      channel: "D1",
      channel_type: "im",
      text: python,
      ts: "1786320000.000100",
    });

    expect(dm?.content).toEqual([
      {
        text: ["def check(a, b):", "    if a < b && b > 0:", "        return a & b"].join("\n"),
        type: "text",
      },
    ]);

    const tabbed = await normalize({
      channel: "D1",
      channel_type: "im",
      text: "target:\n\tcmd  --flag   value\n\t\tnested",
      ts: "1786320001.000100",
    });

    expect(tabbed?.content).toEqual([
      {
        text: "target:\n\tcmd  --flag   value\n\t\tnested",
        type: "text",
      },
    ]);
  });

  it("keeps leading indentation on the first line while dropping leading blank lines and trailing space", async () => {
    const indentedBlock = await normalize({
      channel: "D1",
      channel_type: "im",
      text: "\n   \n    if a &lt; b:\n        return a &amp; b   \n\n",
      ts: "1786320007.000100",
    });

    expect(indentedBlock?.content).toEqual([
      {
        text: "    if a < b:\n        return a & b",
        type: "text",
      },
    ]);

    const afterMentionLine = await normalize({
      channel: "C1",
      channel_type: "channel",
      text: "<@U0BOT>\n    if x &gt; 0:\n        return y  ",
      ts: "1786320008.000100",
    });

    expect(afterMentionLine?.content).toEqual([
      {
        text: "    if x > 0:\n        return y",
        type: "text",
      },
    ]);
  });

  it("decodes each entity once without double-unescaping literal entities", async () => {
    const event = await normalize({
      channel: "D1",
      channel_type: "im",
      text: 'const html = "&amp;lt;div&amp;gt;"; // &amp;amp; stays &amp;',
      ts: "1786320002.000100",
    });

    expect(event?.content).toEqual([
      {
        text: 'const html = "&lt;div&gt;"; // &amp; stays &',
        type: "text",
      },
    ]);
  });

  it("strips bot mentions cleanly without disturbing surrounding code or literal escaped mentions", async () => {
    const leading = await normalize({
      channel: "C1",
      channel_type: "channel",
      text: "<@U0BOT>   fix this:\n    const items: Array&lt;string&gt; = [];",
      ts: "1786320003.000100",
    });

    expect(leading?.content).toEqual([
      {
        text: "fix this:\n    const items: Array<string> = [];",
        type: "text",
      },
    ]);

    const middle = await normalize({
      channel: "C1",
      channel_type: "channel",
      text: "please  <@U0BOT|opensteer>   check  this",
      ts: "1786320004.000100",
    });

    expect(middle?.content).toEqual([{ text: "please check  this", type: "text" }]);

    const lineBoundary = await normalize({
      channel: "C1",
      channel_type: "channel",
      text: "check this <@U0BOT>\n    if x &gt; 0:\n        pass",
      ts: "1786320005.000100",
    });

    expect(lineBoundary?.content).toEqual([
      {
        text: "check this\n    if x > 0:\n        pass",
        type: "text",
      },
    ]);

    const escapedMention = await normalize({
      channel: "D1",
      channel_type: "im",
      text: 'const raw = "&lt;@U0BOT&gt;";',
      ts: "1786320006.000100",
    });

    expect(escapedMention?.content).toEqual([
      {
        text: 'const raw = "<@U0BOT>";',
        type: "text",
      },
    ]);
  });
});

async function normalize(event: Record<string, unknown>): Promise<NormalizedChannelEvent | null> {
  return normalizeSlackEvent(
    {
      api_app_id: "A1",
      event: { type: "message", user: "U1", ...event },
      event_id: "Ev1",
      event_time: 1_786_320_000,
      team_id: "T1",
      type: "event_callback",
    },
    {
      botUserId,
      displayName: vi.fn(async () => "Ada"),
      receivedAt: new Date("2026-08-10T00:00:00.000Z"),
    },
  );
}
