import type { DeviceId, RunnerId } from "@opensteer/core";
import {
  compileDevicePolicy,
  deviceAccess,
  deviceAllowed,
  deviceRulesAfterPolicyEdit,
  type MachineAccessPolicy,
} from "@opensteer/protocol";
import { compileDeviceAccess, deviceRules } from "./device-access-compiler.js";
import { deviceTasksChanged } from "./device-tasks-changed.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import type { OpensteerStore } from "./store.js";

/**
 * Leaves a device with this policy, as an earlier release could have stored it, the parts no
 * setting reaches any more included. A person changes one with `access.set`.
 */
export async function storeDevicePolicy(
  store: OpensteerStore,
  device: DeviceId | { readonly runnerId: RunnerId },
  policy: MachineAccessPolicy,
): Promise<number> {
  const deviceId =
    typeof device === "string" ? device : await store.requireSelfDeviceId(device.runnerId);
  return commitPersonalMutation(store.database, async (tx, mutation) => {
    const { accessPolicy: stored, kind } = await tx
      .selectFrom("devices")
      .select(["accessPolicy", "kind"])
      .where("id", "=", deviceId)
      .executeTakeFirstOrThrow();
    const main = kind === "home";
    const held = deviceAllowed(stored);
    const edited = {
      ...policy,
      use: main || (policy.use ?? held.use),
      browser: policy.browser ?? held.browser,
      apps: policy.apps ?? held.apps,
      agents: policy.agents ?? held.agents,
    };
    const saved = await compileDeviceAccess(tx, deviceId, {
      policy: compileDevicePolicy({
        ...edited,
        main,
        ...deviceRulesAfterPolicyEdit({ ...stored, rules: deviceRules(stored) }, edited),
      }),
      forceRevision: true,
    });
    mutation.bumpResource("machine");
    mutation.bumpResource("browser-availability");
    mutation.bumpResource("browser-placement");
    if (deviceAccess(stored).agents !== deviceAccess(saved.policy).agents)
      await deviceTasksChanged(tx, mutation, deviceId);
    return saved.revision;
  });
}
