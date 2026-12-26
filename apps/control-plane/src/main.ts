import { outliveUnheardFailures } from "@opensteer/shared/unheardFailures";
import { loadControlPlaneConfig } from "./config.js";
import { startControlPlane } from "./server/runtime.js";
import { workspaceDependencies, WorkspaceExtensionError } from "./server/workspace-extension.js";

async function main(): Promise<void> {
  const config = loadControlPlaneConfig();
  const runtime = await startControlPlane(
    config,
    workspaceDependencies(config, process.env.OPENSTEER_ACCOUNT_WORKSPACE_API),
  );
  outliveUnheardFailures((failure) => console.error("A failure nobody waited for", failure));
  let closing = false;
  const close = () => {
    if (closing) return;
    closing = true;
    void runtime.close().then(
      () => process.exit(0),
      (error: unknown) => {
        console.error(error);
        process.exit(1);
      },
    );
  };
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
}

main().catch((error: unknown) => {
  console.error(error instanceof WorkspaceExtensionError ? error.message : error);
  process.exitCode = 1;
});
