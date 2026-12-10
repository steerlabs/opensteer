import { readPhoneTree, type PhoneNode } from "@opensteer/protocol";
import { describe, expect, it } from "vitest";
import { MockHostClient } from "./mock-host-client.js";
import { mockElsewherePluginId, mockElsewhereTree, mockPhoneLayout } from "./mock-phone-layout.js";

/** The rows' titles in the tree's section. */
function rowTitles(tree: readonly PhoneNode[]): string[] {
  const section = tree.find((node) => node.type === "Section");
  if (section?.type !== "Section") throw new Error("Expected the threads' section");
  return section.children.flatMap((node) => (node.type === "Row" ? [node.title] : []));
}

describe("the mock phone interface", () => {
  it("publishes a sidebar tree that reads with nothing left out", () => {
    const read = readPhoneTree(mockElsewhereTree());
    expect(read?.dropped).toEqual([]);
    expect(read?.tree.map(({ type }) => type)).toEqual([
      "Tabs",
      "NeedsYou",
      "Section",
      "Tasks",
      "Done",
    ]);
    expect(rowTitles(read!.tree)).toEqual([
      "Launch checklist",
      "Pricing page copy",
      "Offsite venues",
    ]);
  });

  it("runs the tree's tool actions as the plugin would, and reads the tree again", async () => {
    const client = new MockHostClient({ latencyMs: 0, phoneLayout: "elsewhere" });
    try {
      expect(client.phoneInterface.view()).toMatchObject({
        layout: mockPhoneLayout,
        screens: true,
      });
      let key = 0;
      const call = async (tool: string, input: Record<string, string> = {}) => {
        const answer = await client.rpc["plugins.call"]({
          pluginId: mockElsewherePluginId,
          tool,
          input,
          idempotencyKey: `call-${(key += 1)}`,
          ...(tool === "sidebar" ? { readOnly: true as const } : {}),
        });
        if (!answer.ok) throw new Error(answer.error.message);
        return answer.data.result as { status: string; value: unknown };
      };
      const titles = async () => rowTitles(readPhoneTree((await call("sidebar")).value)!.tree);

      expect(await call("archiveThread", { thread: "pricing" })).toMatchObject({
        status: "completed",
      });
      expect(await call("startThread", { title: "Offsite budget", note: "" })).toMatchObject({
        status: "completed",
      });
      expect(await titles()).toEqual(["Offsite budget", "Launch checklist", "Offsite venues"]);
      expect(await call("archiveThread", { thread: "launch" })).toMatchObject({
        status: "completed",
      });
      expect(await titles()).toEqual(["Offsite budget", "Offsite venues"]);
      // The started thread's row opens on the interface's screen and the plugin's page alike.
      const shown = (url: string) => decodeURIComponent(url);
      const elsewhere = client.enginePlugins.elsewhere;
      expect(shown(elsewhere.screen("/thread?row=started-1", "dark"))).toContain(
        "<h1>Offsite budget</h1>",
      );
      expect(shown(elsewhere.page("/threads/started-1", "dark"))).toContain(
        "<h1>Offsite budget</h1>",
      );
      expect(shown(elsewhere.page("/threads/launch", "dark"))).not.toContain("Launch checklist");
    } finally {
      client.dispose();
    }
  });
});
