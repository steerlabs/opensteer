/** One catalog-derived contract table compiled by the Mac helper and iPhone pod. */
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const contractsOutput = path.resolve(
  fileURLToPath(
    new URL(
      "../packages/apple-data/Sources/OpensteerAppleData/Resources/contracts.json",
      import.meta.url,
    ),
  ),
);
const sharedToolsOutput = path.resolve(
  fileURLToPath(
    new URL(
      "../packages/apple-data/Sources/OpensteerAppleData/Resources/tools.json",
      import.meta.url,
    ),
  ),
);
const macMessagesToolsOutput = path.resolve(
  fileURLToPath(
    new URL(
      "../apps/desktop/native/apple-data-helper/Sources/AppleDataHelperKit/Resources/apple-messages-tools.json",
      import.meta.url,
    ),
  ),
);
const iphoneContractsOutput = path.resolve(
  fileURLToPath(
    new URL(
      "../apps/mobile/modules/iphone-apps/ios/Sources/IphoneAppsCore/IphoneContracts.generated.swift",
      import.meta.url,
    ),
  ),
);
const iphoneToolsOutput = path.resolve(
  fileURLToPath(
    new URL(
      "../apps/mobile/modules/iphone-apps/ios/Sources/IphoneAppsCore/IphonePluginTools.generated.swift",
      import.meta.url,
    ),
  ),
);

interface GeneratedPluginTool {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly outputSchema?: Readonly<Record<string, unknown>>;
  readonly readOnly: boolean;
}

function swiftRawMultilineString(content: string): string {
  let hashes = "#";
  while (content.includes(`"""${hashes}`)) hashes += "#";
  return `${hashes}"""\n${content}\n"""${hashes}`;
}

export async function generateAppleDataContracts(): Promise<void> {
  // Loaded here, not by `--help`: Prettier and the catalogs are most of this script's imports.
  const [
    { format, resolveConfig },
    { getDeviceDefinition },
    { isComputerAppDefinition },
    { computerAppOperationContract, computerAppTools },
    { createIntegrationId },
    { computerUseDataApps, iphoneDataAppIds },
  ] = await Promise.all([
    import("prettier"),
    import("../packages/integration-catalog/src/devices.js"),
    import("../packages/integration-core/src/computer-app.js"),
    import("../packages/integration-core/src/computer-app-tools.js"),
    import("../packages/integration-core/src/ids.js"),
    import("../packages/protocol/src/computer-use.js"),
  ]);
  const placeholderConnectionId = createIntegrationId("connection");
  const toolsForDefinition = (definitionId: string): readonly GeneratedPluginTool[] => {
    const definition = getDeviceDefinition(definitionId);
    if (!definition || !isComputerAppDefinition(definition)) {
      throw new Error(
        `The Apple data package serves ${definitionId}, which the catalog has no computer app for`,
      );
    }
    return computerAppTools(definition, "read-write", placeholderConnectionId).map((tool) => ({
      name: tool.name,
      title: tool.title,
      description: tool.description,
      inputSchema: tool.inputSchema,
      ...(tool.outputSchema !== null ? { outputSchema: tool.outputSchema } : {}),
      readOnly: tool.annotations.readOnlyHint === true,
    }));
  };
  const formatJsonForPath = async (targetPath: string, value: unknown): Promise<string> => {
    const config = await resolveConfig(targetPath);
    return format(JSON.stringify(value, null, 2), {
      ...config,
      filepath: targetPath,
      parser: "json",
    });
  };
  const apps = Object.entries(computerUseDataApps).map(([definitionId, grant]) => {
    const definition = getDeviceDefinition(definitionId);
    if (!definition || !isComputerAppDefinition(definition)) {
      throw new Error(
        `The Apple data package serves ${definitionId}, which the catalog has no computer app for`,
      );
    }
    return {
      definitionId,
      grant,
      operations: definition.config.operations.map((operation) => ({
        contract: computerAppOperationContract(operation),
        effect: operation.effect,
        name: operation.name,
      })),
    };
  });
  await rm(
    new URL(
      "../packages/apple-data/Sources/OpensteerAppleData/DataContracts.generated.swift",
      import.meta.url,
    ),
    { force: true },
  );
  await mkdir(path.dirname(contractsOutput), { recursive: true });
  await writeFile(
    contractsOutput,
    await format(
      JSON.stringify(
        {
          grants: Object.fromEntries(apps.map(({ definitionId, grant }) => [definitionId, grant])),
          operations: Object.fromEntries(
            apps.map(({ definitionId, operations }) => [
              definitionId,
              Object.fromEntries(
                operations.map(({ name, contract, effect }) => [name, { contract, effect }]),
              ),
            ]),
          ),
        },
        null,
        2,
      ),
      { parser: "json" },
    ),
  );
  const sharedApplePluginIds = Object.keys(computerUseDataApps).filter(
    (id) => id !== "apple-messages",
  );
  await writeFile(
    sharedToolsOutput,
    await formatJsonForPath(
      sharedToolsOutput,
      Object.fromEntries(sharedApplePluginIds.map((id) => [id, toolsForDefinition(id)])),
    ),
  );
  await mkdir(path.dirname(macMessagesToolsOutput), { recursive: true });
  await writeFile(
    macMessagesToolsOutput,
    await formatJsonForPath(macMessagesToolsOutput, {
      "apple-messages": toolsForDefinition("apple-messages"),
    }),
  );
  const iphoneOperations = iphoneDataAppIds
    .map((id) => {
      const definition = getDeviceDefinition(id);
      if (!definition || !isComputerAppDefinition(definition))
        throw new Error(`Missing iPhone definition: ${id}`);
      return (
        `    ${JSON.stringify(id)}: [\n` +
        definition.config.operations
          .map(
            (operation) =>
              `      ${JSON.stringify(operation.name)}: DataOperationContract(contract: ${JSON.stringify(computerAppOperationContract(operation))}, effect: .${operation.effect}),\n`,
          )
          .join("") +
        "    ],\n"
      );
    })
    .join("");
  await writeFile(
    iphoneContractsOutput,
    "// Generated by scripts/generate-apple-data-contracts.ts. Do not edit.\n" +
      "import OpensteerAppleData\n\npublic enum IphoneContracts {\n" +
      `  public static let operations: [String: [String: DataOperationContract]] = [\n${iphoneOperations}  ]\n}\n`,
    { encoding: "utf8", mode: 0o644 },
  );
  const iphoneToolsJson = JSON.stringify(
    Object.fromEntries(iphoneDataAppIds.map((id) => [id, toolsForDefinition(id)])),
    null,
    2,
  );
  await writeFile(
    iphoneToolsOutput,
    "// Generated by scripts/generate-apple-data-contracts.ts. Do not edit.\n" +
      "import Foundation\nimport OpensteerAppleData\n\npublic enum IphonePluginTools {\n" +
      `  public static let jsonData = Data(\n${swiftRawMultilineString(iphoneToolsJson)}.utf8\n  )\n` +
      "  public static let tools: [String: [PluginTool]] = {\n" +
      "    do { return try PluginTools.decodeTable(from: jsonData) }\n" +
      '    catch { preconditionFailure("Invalid generated iPhone plugin tool table: \\(error)") }\n' +
      "  }()\n}\n",
    { encoding: "utf8", mode: 0o644 },
  );
}

const usage = `Usage: pnpm exec tsx scripts/generate-apple-data-contracts.ts [--help]

Regenerates the catalog-derived Apple data contract and MCP tool tables compiled by
the Mac helper and iPhone pod:
  - packages/apple-data/Sources/OpensteerAppleData/Resources/contracts.json
  - packages/apple-data/Sources/OpensteerAppleData/Resources/tools.json
  - apps/desktop/native/apple-data-helper/Sources/AppleDataHelperKit/Resources/apple-messages-tools.json
  - apps/mobile/modules/iphone-apps/ios/Sources/IphoneAppsCore/IphoneContracts.generated.swift
  - apps/mobile/modules/iphone-apps/ios/Sources/IphoneAppsCore/IphonePluginTools.generated.swift

Verify afterwards:
  swift test --package-path packages/apple-data
  swift test --package-path apps/mobile/modules/iphone-apps/ios
  swift build --package-path apps/mobile/modules/iphone-apps/ios --product IphoneAppsVectors
  OPENSTEER_IPHONE_APPS_NATIVE_TESTS=1 pnpm exec vitest run tests/iphone-apps-wire.test.ts apps/host/src/plugins/parts/builtin-mcp-wire.test.ts tests/helper-data-contracts.test.ts tests/iphone-provider-contracts.test.ts
`;

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    process.stdout.write(usage);
  } else {
    await generateAppleDataContracts();
  }
}
