import { sql } from "kysely";
import { loadControlPlaneConfig } from "../config.js";
import { createControlPlaneDatabase } from "../database/database.js";
import { ControlPlaneError } from "../server/errors.js";
import { workspaceDependencies } from "../server/workspace-extension.js";
import { operatorAction, runCloudComputerOperator } from "./operator.js";
import { CloudComputerSecretCipher } from "./secret-cipher.js";
import { CloudComputerStore } from "./store.js";
import { CloudComputerStripe } from "./stripe.js";

/** One operator command with the settings of the Account it runs beside. */
export async function operateCloudComputers(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  loadExtension?: Parameters<typeof workspaceDependencies>[2],
): Promise<unknown> {
  const action = operatorAction(args);
  const config = loadControlPlaneConfig(env);
  const cloud = config.cloudComputers;
  if (!cloud) throw new ControlPlaneError("unavailable", "Cloud Computers are disabled");
  const db = createControlPlaneDatabase({
    connectionString: config.databaseUrl,
    // Billing reconciliation keeps its advisory lock on one session while using the other.
    maxConnections: 2,
  });
  try {
    const changeStop = args[0] === "stop" || args[0] === "unstop";
    const load = async () => {
      if (
        !changeStop &&
        args[0] !== "give" &&
        args[0] !== "browser-take-over" &&
        !(args[0] === "browser-only" && args[1] === "set" && args[2] !== "0") &&
        !(args[0] === "browser-only" && args[1] === "signup" && args[3] !== "0")
      )
        return undefined;
      const { workspaces } = workspaceDependencies(
        config,
        env.OPENSTEER_ACCOUNT_WORKSPACE_API,
        loadExtension,
      );
      return workspaces?.(db);
    };
    const workspaces = await load().catch((error: unknown) => {
      if (!changeStop) throw error;
      return undefined;
    });
    const store = new CloudComputerStore(db, {
      config: cloud,
      operator: true,
      accountOrigin: config.publicOrigin,
      portalOrigin: config.portalOrigin,
      cipher: new CloudComputerSecretCipher(config.adoptionOperationKey),
      stripe: new CloudComputerStripe({
        key: cloud.stripeKey,
        returnUrl: config.publicOrigin,
        tax: cloud.billing.tax,
      }),
      ...(workspaces ? { workspaces } : {}),
    });
    if (args[0] === "give" && args[1]) {
      const warning = await store.browserOnly.giftWarning(args[1]);
      if (warning) console.warn(warning);
    }
    if (action) {
      const hold = args[0] === "home-release-hold";
      const id = env.OPENSTEER_OPERATOR_ID?.trim();
      const why = env.OPENSTEER_OPERATOR_REASON?.trim();
      const actor = id && /^[a-zA-Z0-9@._-]{1,128}$/u.test(id) ? id : undefined;
      const reason = why && why.length <= 500 ? why : undefined;
      if (!actor || !reason)
        console.warn("Missing or invalid operator details will be recorded as “not given”.");
      // Commit separately so a refused change leaves its record. An emergency hold must
      // still work if the table is absent or locked during an upgrade.
      try {
        await db.transaction().execute(async (tx) => {
          await sql`set local lock_timeout = '500ms'`.execute(tx);
          if (hold) await sql`set local statement_timeout = '1s'`.execute(tx);
          await tx
            .insertInto("cloudComputerOperatorActions")
            .values({ actor: actor ?? "not given", action, reason: reason ?? "not given" })
            .execute();
        });
      } catch (error) {
        if (!hold) throw error;
        console.warn("The release hold could not be recorded in the operator log. Continuing.");
      }
    }
    return await runCloudComputerOperator(store, args);
  } finally {
    await db.destroy();
  }
}
