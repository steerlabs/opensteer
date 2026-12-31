import { describe, expect, it } from "vitest";
import { messageActions } from "./message-actions.js";

const titles = (options: Parameters<typeof messageActions>[0]): readonly string[] =>
  messageActions(options).map(({ title }) => title);

describe("what holding a message offers", () => {
  it("offers a person's own bubble only what they can do with their words", () => {
    expect(titles({})).toEqual(["Copy", "Select", "Share…"]);
  });

  it("offers a reply Reply first and Run Details last, in groups of their own", () => {
    const actions = messageActions({ onActivity: () => undefined, onReply: () => undefined });
    expect(actions.map(({ group, title }) => [group, title])).toEqual([
      [0, "Reply"],
      [1, "Copy"],
      [1, "Select"],
      [1, "Share…"],
      [2, "Run Details"],
    ]);
  });

  it("offers the whole of a reply drawn as several bubbles, beside the one held", () => {
    expect(titles({ whole: "All of it" })).toEqual([
      "Copy",
      "Copy Whole Reply",
      "Select",
      "Share…",
    ]);
  });

  it("keeps everything but words on a reply with none to copy", () => {
    expect(
      titles({
        onActivity: () => undefined,
        onReply: () => undefined,
        reportId: "message",
        worded: false,
      }),
    ).toEqual(["Reply", "Run Details", "Report…"]);
  });

  it("offers to fork a task from a reply, ahead of what copies it", () => {
    const fork = titles({ onFork: () => undefined, reportId: "message", selectable: true });
    expect(fork).toEqual(["Fork from here", "Copy", "Share…", "Report…"]);
    expect(
      titles({
        onFork: () => undefined,
        onReply: () => undefined,
        worded: false,
        reportId: "file",
      }),
    ).toEqual(["Fork from here", "Reply", "Report…"]);
  });

  it("offers to edit and fork a task from a person's own message, with words or only files", () => {
    const history = { onEdit: () => undefined, onFork: () => undefined };
    expect(titles(history)).toEqual([
      "Edit from here",
      "Fork from here",
      "Copy",
      "Select",
      "Share…",
    ]);
    expect(titles({ ...history, worded: false })).toEqual(["Edit from here", "Fork from here"]);
  });

  it("lets an agent's message be reported, and never a person's own", () => {
    expect(titles({ reportId: "message" })).toContain("Report…");
    expect(titles({})).not.toContain("Report…");
  });

  it("offers no Select where the words can already be selected", () => {
    expect(titles({ reportId: "message", selectable: true })).toEqual([
      "Copy",
      "Share…",
      "Report…",
    ]);
  });

  it("names a code bubble's copy, and has nothing to select in it", () => {
    expect(titles({ code: true })).toEqual(["Copy Code", "Share…"]);
  });
});
