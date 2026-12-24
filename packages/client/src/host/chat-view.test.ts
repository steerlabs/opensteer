import { ChannelComputerSchema, type ChannelComputer } from "@opensteer/channel-core";
import { createId } from "@opensteer/core";
import { expect, it } from "vitest";
import { computerChannelSetup } from "./chat-view.js";

const mac = (name: string, missing: ChannelComputer["missing"], provider = "imessage") =>
  ChannelComputerSchema.parse({
    provider,
    runnerId: createId("runner"),
    name,
    pluginId: "plg_messages",
    missing,
  });

it("offers the computers the Home would take, and no other", () => {
  const [mini, book] = [mac("Mac mini", null), mac("MacBook Air", null)];
  expect(
    computerChannelSetup(
      [mac("Studio", "off"), mini!, book!, mac("Other", null, "other")],
      "imessage",
    ),
  ).toEqual({ ready: [mini, book], missing: null });
});

it("says what the nearest computer is missing, and whose page puts it right", () => {
  const said = (...computers: ChannelComputer[]) =>
    computerChannelSetup(computers, "imessage").missing;
  expect(said()).toEqual({
    text: "Messages isn’t on any of your Macs yet. Install it from the catalog first.",
    link: { pluginId: null },
  });
  // One added at a time, each nearer to working than those before it.
  const computers: ChannelComputer[] = [];
  for (const [missing, text] of [
    ["offline", "Mac is offline. Open Opensteer on it first."],
    ["off", "Messages is off on Mac. Allow it there first."],
    [
      "read-only",
      "Messages has read-only tools on Mac, so it can’t send. Choose all tools there first.",
    ],
    ["permissions", "Messages is off in macOS on Mac. Turn it on there first."],
    ["starting", "Mac is still starting. This page goes on when it’s ready."],
  ] as const) {
    computers.push(mac("Mac", missing));
    // No page helps a Mac that is away or on its way.
    const link = ["offline", "starting"].includes(missing) ? null : { pluginId: "plg_messages" };
    expect(said(...computers)).toEqual({ text, link });
  }
});
