import { loadControlPlaneConfig } from "../config.js";
import { createControlPlaneDatabase } from "../database/database.js";
import { ControlPlaneError } from "../server/errors.js";
import { workspaceDependencies } from "../server/workspace-extension.js";
import { runCloudComputerOperator } from "./operator.js";
import { CloudComputerSecretCipher } from "./secret-cipher.js";
import { CloudComputerStore } from "./store.js";
import { CloudComputerStripe } from "./stripe.js";

/** One operator command with the settings of the Account it runs beside. */
export async function operateCloudComputers(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  loadExtension?: Parameters<typeof workspaceDependencies>[2],
): Promise<unknown> {
  const config = loadControlPlaneConfig(env);
  const cloud = config.cloudComputers;
  if (!cloud) throw new ControlPlaneError("unavailable", "Cloud Computers are disabled");
  const db = createControlPlaneDatabase({
    connectionString: config.databaseUrl,
    // Billing reconciliation keeps its advisory lock on one session while using the other.
    maxConnections: 2,
  });
  try {
    // Only a new computer asks who builds its Linux, and whether there is room for one more; and
    // only opening places whether there is a browser fleet for whoever comes.
    const { workspaces } =
      args[0] === "give" || (args[0] === "browser-only" && args[1] === "set" && args[2] !== "0")
        ? workspaceDependencies(config, env.OPENSTEER_ACCOUNT_WORKSPACE_API, loadExtension)
        : {};
    const store = new CloudComputerStore(db, {
      config: cloud,
      accountOrigin: config.publicOrigin,
      portalOrigin: config.portalOrigin,
      cipher: new CloudComputerSecretCipher(config.adoptionOperationKey),
      stripe: new CloudComputerStripe({ key: cloud.stripeKey, returnUrl: config.publicOrigin }),
      ...(workspaces ? { workspaces: await workspaces(db) } : {}),
    });
    return await runCloudComputerOperator(store, args);
  } finally {
    await db.destroy();
  }
}
