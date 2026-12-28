import { NormalizedChannelEventSchema, type NormalizedChannelEvent } from "@opensteer/channel-core";
import { describe, expect, it, vi } from "vitest";
import { normalizeSlackEvent } from "./events.js";

const botUserId = "U0BOT";

describe("normalizeSlackEvent shared files", () => {
  it("carries a shared file alongside accompanying text as a valid artifact part", async () => {
    const event = await normalize({
      channel: "D1",
      channel_type: "im",
      files: [{ id: "F1", mimetype: "image/png", name: "screen.png", size: 2048 }],
      subtype: "file_share",
      text: "why is this red?",
      ts: "1786320000.000100",
    });

    expect(event).not.toBeNull();
    expect(NormalizedChannelEventSchema.parse(event).content).toEqual([
      { text: "why is this red?", type: "text" },
      {
        artifactId: "F1",
        mediaType: "image/png",
        name: "screen.png",
        sizeBytes: 2048,
        type: "artifact",
      },
    ]);
  });

  it("omits the no-text placeholder when a message carries only a file", async () => {
    const dmEvent = await normalize({
      channel: "D1",
      channel_type: "im",
      files: [{ id: "F2", mimetype: "application/pdf", name: "report.pdf" }],
      subtype: "file_share",
      text: "",
      ts: "1786320001.000100",
    });

    expect(dmEvent).not.toBeNull();
    expect(NormalizedChannelEventSchema.parse(dmEvent).content).toEqual([
      {
        artifactId: "F2",
        mediaType: "application/pdf",
        name: "report.pdf",
        type: "artifact",
      },
    ]);

    const channelEvent = await normalize({
      channel: "C1",
      channel_type: "channel",
      files: [{ id: "F3", name: "trace.log" }],
      subtype: "file_share",
      text: "<@U0BOT>",
      ts: "1786320002.000100",
    });

    expect(channelEvent).toMatchObject({
      content: [
        {
          artifactId: "F3",
          mediaType: "application/octet-stream",
          name: "trace.log",
          type: "artifact",
        },
      ],
      trigger: "mention",
    });
  });

  it("falls back to title or generic file name, handles empty file_share arrays, and stays within part limits", async () => {
    const fallbackNames = await normalize({
      channel: "D1",
      channel_type: "im",
      files: [
        { name: "   ", title: "Error screenshot" },
        { id: "F4", mimetype: null, name: null, size: -5, title: "" },
      ],
      subtype: "file_share",
      text: "compare these",
      ts: "1786320003.000100",
    });

    expect(NormalizedChannelEventSchema.parse(fallbackNames).content).toEqual([
      { text: "compare these", type: "text" },
      {
        artifactId: "slack-file-1",
        mediaType: "application/octet-stream",
        name: "Error screenshot",
        type: "artifact",
      },
      {
        artifactId: "F4",
        mediaType: "application/octet-stream",
        name: "file",
        type: "artifact",
      },
    ]);

    const emptyFileShare = await normalize({
      channel: "D1",
      channel_type: "im",
      files: [],
      subtype: "file_share",
      text: "",
      ts: "1786320004.000100",
    });

    expect(NormalizedChannelEventSchema.parse(emptyFileShare).content).toEqual([
      {
        artifactId: "slack-file-1",
        mediaType: "application/octet-stream",
        name: "file",
        type: "artifact",
      },
    ]);

    const manyFiles = await normalize({
      channel: "D1",
      channel_type: "im",
      files: Array.from({ length: 70 }, (_, index) => ({
        id: `F${index}`,
        name: `file-${index}.txt`,
      })),
      subtype: "file_share",
      text: "lots of files",
      ts: "1786320005.000100",
    });

    const parsedMany = NormalizedChannelEventSchema.parse(manyFiles);
    expect(parsedMany.content).toHaveLength(64);
    expect(parsedMany.content[0]).toEqual({ text: "lots of files", type: "text" });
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
