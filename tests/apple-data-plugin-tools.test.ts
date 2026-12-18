import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { getDeviceDefinition } from "../packages/integration-catalog/src/devices.js";
import { isComputerAppDefinition } from "../packages/integration-core/src/computer-app.js";
import { computerAppTools } from "../packages/integration-core/src/computer-app-tools.js";
import { createIntegrationId } from "../packages/integration-core/src/ids.js";
import { generateAppleDataContracts } from "../scripts/generate-apple-data-contracts.js";

interface GeneratedTool {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly outputSchema?: Readonly<Record<string, unknown>>;
  readonly readOnly: boolean;
}

const sharedToolsUrl = new URL(
  "../packages/apple-data/Sources/OpensteerAppleData/Resources/tools.json",
  import.meta.url,
);
const macMessagesToolsUrl = new URL(
  "../apps/desktop/native/apple-data-helper/Sources/AppleDataHelperKit/Resources/apple-messages-tools.json",
  import.meta.url,
);
const iphoneToolsUrl = new URL(
  "../apps/mobile/modules/iphone-apps/ios/Sources/IphoneAppsCore/IphonePluginTools.generated.swift",
  import.meta.url,
);

const regenerateHint =
  "Regenerate Apple data contracts and MCP tool lists with: pnpm exec tsx scripts/generate-apple-data-contracts.ts";

function expectedTools(pluginId: string): readonly GeneratedTool[] {
  const definition = getDeviceDefinition(pluginId);
  expect(definition, `${pluginId} must be defined in the catalog`).toBeDefined();
  expect(isComputerAppDefinition(definition!), `${pluginId} must be a computer app`).toBe(true);
  if (!definition || !isComputerAppDefinition(definition)) {
    throw new Error(`Missing computer app definition for ${pluginId}`);
  }
  return computerAppTools(definition, "read-write", createIntegrationId("connection")).map(
    (tool) => ({
      name: tool.name,
      title: tool.title,
      description: tool.description,
      inputSchema: tool.inputSchema,
      ...(tool.outputSchema !== null ? { outputSchema: tool.outputSchema } : {}),
      readOnly: tool.annotations.readOnlyHint === true,
    }),
  );
}

function parseIphoneGeneratedTools(swiftSource: string): Record<string, readonly GeneratedTool[]> {
  const match = swiftSource.match(/(#+?)"""\n([\s\S]*?)\n"""\1\.utf8/u);
  expect(match, "IphonePluginTools.generated.swift must embed a raw JSON string").not.toBeNull();
  return JSON.parse(match![2]!) as Record<string, readonly GeneratedTool[]>;
}

describe("generated Apple device plugin MCP tool lists", () => {
  it("keeps checked-in resources current and matches computerAppTools for every built-in plugin key", async () => {
    const checkedInShared = await readFile(sharedToolsUrl, "utf8");
    const checkedInMessages = await readFile(macMessagesToolsUrl, "utf8");

    await generateAppleDataContracts();

    const regeneratedShared = await readFile(sharedToolsUrl, "utf8");
    const regeneratedMessages = await readFile(macMessagesToolsUrl, "utf8");
    expect(regeneratedShared, regenerateHint).toBe(checkedInShared);
    expect(regeneratedMessages, regenerateHint).toBe(checkedInMessages);

    const sharedTable = JSON.parse(regeneratedShared) as Record<string, readonly GeneratedTool[]>;
    const messagesTable = JSON.parse(regeneratedMessages) as Record<
      string,
      readonly GeneratedTool[]
    >;
    const iphoneTable = parseIphoneGeneratedTools(await readFile(iphoneToolsUrl, "utf8"));

    expect(Object.keys(sharedTable).sort()).toEqual([
      "apple-calendar",
      "apple-contacts",
      "apple-reminders",
    ]);
    expect(Object.keys(messagesTable)).toEqual(["apple-messages"]);
    expect(Object.keys(iphoneTable).sort()).toEqual(["iphone-location", "iphone-photos"]);

    const combined: Record<string, readonly GeneratedTool[]> = {
      ...sharedTable,
      ...messagesTable,
      ...iphoneTable,
    };
    for (const [pluginId, generated] of Object.entries(combined)) {
      expect(generated, `${pluginId} (${regenerateHint})`).toEqual(expectedTools(pluginId));
    }
  });
});
