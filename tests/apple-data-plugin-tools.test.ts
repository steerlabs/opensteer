import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { getDeviceDefinition } from "../packages/integration-catalog/src/devices.js";
import {
  isComputerAppDefinition,
  parseComputerAppConfig,
} from "../packages/integration-core/src/computer-app.js";
import { computerAppTools } from "../packages/integration-core/src/computer-app-tools.js";
import { createIntegrationId } from "../packages/integration-core/src/ids.js";
import { validateJsonSchema } from "../packages/shared/src/jsonSchemaValidation.js";
import {
  generateAppleDataTools,
  macPluginToolsPath,
} from "../scripts/generate-apple-data-tools.js";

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
const macPluginIds = [
  "apple-calendar",
  "apple-contacts",
  "apple-messages",
  "apple-reminders",
] as const;
const iphoneToolsUrl = new URL(
  "../apps/mobile/modules/iphone-apps/ios/Sources/IphoneAppsCore/IphoneFeatureTools.generated.swift",
  import.meta.url,
);

const regenerateHint =
  "Regenerate the Apple data MCP tool lists with: pnpm exec tsx scripts/generate-apple-data-tools.ts";
/** What each app answers every tool with, written from its own types by the Swift tests. */
const answerFixtures = [
  "../packages/apple-data/Tests/Fixtures/tool-answers.json",
  "../plugins/apple-messages/Tests/Fixtures/messages-wire.json",
];
const regenerateFixtureHint =
  "Regenerate the answers with OPENSTEER_WRITE_WIRE_FIXTURE=1 swift test --package-path " +
  "packages/apple-data --filter ToolAnswersTests, or plugins/apple-messages --filter MessagesWireTests";

const operationsOf = (pluginId: string) =>
  parseComputerAppConfig(getDeviceDefinition(pluginId)!).operations;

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
  expect(match, "IphoneFeatureTools.generated.swift must embed a raw JSON string").not.toBeNull();
  return JSON.parse(match![2]!) as Record<string, readonly GeneratedTool[]>;
}

describe("generated Apple device plugin MCP tool lists", () => {
  it("keeps checked-in resources current and matches computerAppTools for every plugin", async () => {
    const files = [
      sharedToolsUrl,
      ...macPluginIds.map((id) => pathToFileURL(macPluginToolsPath(id))),
    ];
    const read = async () => await Promise.all(files.map((file) => readFile(file, "utf8")));
    const checkedIn = await read();
    await generateAppleDataTools();
    const [shared, ...mac] = await read();
    expect([shared, ...mac], regenerateHint).toEqual(checkedIn);
    // Made by each build and never checked in.
    const iphone = await readFile(iphoneToolsUrl, "utf8");

    const tables = {
      ...(JSON.parse(shared!) as Record<string, readonly GeneratedTool[]>),
      ...parseIphoneGeneratedTools(iphone),
    };
    expect(Object.keys(tables).sort()).toEqual([
      "apple-calendar",
      "apple-contacts",
      "apple-reminders",
      "calendar",
      "contacts",
      "location",
      "photos",
      "reminders",
    ]);
    for (const [pluginId, generated] of Object.entries(tables))
      expect(generated, `${pluginId} (${regenerateHint})`).toEqual(expectedTools(pluginId));

    // A Mac plugin's are its `tools/list`: the same tools, said as MCP says them.
    for (const [index, pluginId] of macPluginIds.entries()) {
      const operations = operationsOf(pluginId);
      expect(JSON.parse(mac[index]!), pluginId).toEqual(
        expectedTools(pluginId).map(({ readOnly, ...tool }) => {
          const files = operations.find(({ name }) => name === tool.name)?.files;
          return {
            ...tool,
            annotations: { readOnlyHint: readOnly },
            ...(files
              ? { _meta: { "opensteer/files": files === "export" ? "receive" : "send" } }
              : {}),
          };
        }),
      );
    }
  });

  it("has each Mac app answer every tool it lists in the promised shape", async () => {
    const [shared, messages] = await Promise.all(
      answerFixtures.map(
        async (file) =>
          JSON.parse(await readFile(new URL(file, import.meta.url), "utf8")) as Record<
            string,
            Record<string, unknown>
          >,
      ),
    );
    const answers: Record<string, Record<string, unknown> | undefined> = {
      ...shared,
      "apple-messages": messages!.tools,
    };
    for (const pluginId of macPluginIds) {
      const operations = operationsOf(pluginId);
      // A file it hands over is the Runner's to describe to the agent (`run-files.ts`).
      const tools = expectedTools(pluginId).filter(
        (tool) => operations.find(({ name }) => name === tool.name)?.files !== "export",
      );
      const served = answers[pluginId] ?? {};
      expect(Object.keys(served).sort(), `${pluginId} (${regenerateFixtureHint})`).toEqual(
        tools.map(({ name }) => name).sort(),
      );
      for (const tool of tools) {
        expect(tool.outputSchema, `${pluginId}.${tool.name}`).toBeDefined();
        expect(
          validateJsonSchema(tool.outputSchema!, served[tool.name]),
          `${pluginId}.${tool.name}`,
        ).toEqual([]);
      }
    }
  });
});
