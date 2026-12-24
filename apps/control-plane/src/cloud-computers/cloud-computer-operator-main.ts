import { ControlPlaneError } from "../server/errors.js";
import { WorkspaceExtensionError } from "../server/workspace-extension.js";
import { operateCloudComputers } from "./operator-entry.js";
import { cloudComputerOperatorUsage } from "./operator.js";

async function main(args: readonly string[]): Promise<void> {
  if (!args.length || (args.length === 1 && ["--help", "help"].includes(args[0]!))) {
    console.info(cloudComputerOperatorUsage);
    return;
  }
  console.info(JSON.stringify(await operateCloudComputers(args)));
}

main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(
    error instanceof ControlPlaneError || error instanceof WorkspaceExtensionError
      ? error.message
      : "Cloud Computer operator command failed",
  );
  process.exitCode = 1;
});
