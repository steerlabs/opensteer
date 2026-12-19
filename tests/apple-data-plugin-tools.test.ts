import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { getDeviceDefinition } from "../packages/integration-catalog/src/devices.js";
import {
  isComputerAppDefinition,
  parseComputerAppConfig,
} from "../packages/integration-core/src/computer-app.js";
import { computerAppTools } from "../packages/integration-core/src/computer-app-tools.js";
import { createIntegrationId } from "../packages/integration-core/src/ids.js";
import { computerUseDataApps } from "../packages/protocol/src/computer-use.js";
import { validateJsonSchema } from "../packages/shared/src/jsonSchemaValidation.js";
import { generateAppleDataTools } from "../scripts/generate-apple-data-tools.js";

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

const wireFixtureUrl = new URL(
  "../apps/desktop/native/apple-data-helper/Tests/Fixtures/apple-data-wire.json",
  import.meta.url,
);

const regenerateHint =
  "Regenerate the Apple data MCP tool lists with: pnpm exec tsx scripts/generate-apple-data-tools.ts";
const regenerateFixtureHint =
  "Regenerate apple-data-wire.json with: " +
  "(cd apps/desktop && OPENSTEER_WRITE_WIRE_FIXTURE=1 swift test --package-path native/apple-data-helper --filter HelperWireFixtureTests)";

/** What Opensteer Apple Data wrote from its own types: each tool's effect and an answer, and its grants. */
interface WireFixture {
  readonly apps: Readonly<
    Record<string, Readonly<Record<string, { readonly effect: string; readonly output: unknown }>>>
  >;
  readonly grants: unknown;
}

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

    await generateAppleDataTools();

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

  /**
   * The helper and the catalog are different languages, so this reads what the helper itself
   * wrote, `apple-data-wire.json`, and holds it to the catalog and to the protocol.
   */
  it("has Opensteer Apple Data serve every Mac tool as listed, in the promised shape, with the protocol's grants", async () => {
    const fixture = JSON.parse(await readFile(wireFixtureUrl, "utf8")) as WireFixture;
    expect(fixture.grants, regenerateFixtureHint).toEqual(computerUseDataApps);
    expect(Object.keys(fixture.apps).sort(), regenerateFixtureHint).toEqual(
      Object.keys(computerUseDataApps).sort(),
    );
    for (const pluginId of Object.keys(computerUseDataApps)) {
      const definition = getDeviceDefinition(pluginId);
      expect(definition?.adapter).toBe("computer");
      expect(parseComputerAppConfig(definition!).platforms).toEqual(
        pluginId === "apple-messages" ? ["darwin"] : ["darwin", "ios"],
      );
      const tools = expectedTools(pluginId);
      const served = fixture.apps[pluginId] ?? {};
      expect(Object.keys(served).sort(), `${pluginId} (${regenerateFixtureHint})`).toEqual(
        tools.map(({ name }) => name).sort(),
      );
      for (const tool of tools) {
        const answer = served[tool.name]!;
        expect(answer.effect, `${pluginId}.${tool.name}`).toBe(tool.readOnly ? "read" : "write");
        expect(tool.outputSchema, `${pluginId}.${tool.name}`).toBeDefined();
        expect(
          validateJsonSchema(tool.outputSchema!, answer.output),
          `${pluginId}.${tool.name}`,
        ).toEqual([]);
      }
    }
  });
});
