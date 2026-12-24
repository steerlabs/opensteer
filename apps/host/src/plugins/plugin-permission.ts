import { serverProvider } from "./server-provider.js";
import { accessUnavailable, type AccessAsk } from "../access/access-ask.js";
import {
  DeviceFeatureSchema,
  OpensteerError,
  parseDeviceThingId,
  pluginGrantResource,
  type DeviceFeature,
  type RuledTool,
} from "@opensteer/core";
import type { AccessTarget } from "@opensteer/protocol";
import { callerLineage, type AgentCaller } from "../mcp/agent-caller.js";
import { PluginStore } from "@opensteer/database";
import { nameOneAccount } from "./plugin-decision.js";
import { deviceFeatureProvider } from "./provider-names.js";
export {
  asksWhenCalled,
  callAsksFirst,
  pluginAskMessage,
  pluginAsksFirst,
  pluginDecision,
  programAsksFirst,
  scopedAccountLinks,
} from "./plugin-decision.js";

/** Match one resolved engine path to the device, plugin or linked account it uses. */
export async function pluginAccessTarget(
  access: AccessAsk,
  caller: AgentCaller,
  plugin: string,
  tool: RuledTool | undefined,
  input: unknown,
  linked?: readonly string[],
): Promise<Extract<AccessTarget, { kind: "plugin" | DeviceFeature }> | null> {
  const feature = deviceFeatureProvider(plugin);
  if (feature) {
    const { deviceId, thing } = parseDeviceThingId(feature)!;
    const kind = DeviceFeatureSchema.safeParse(thing).data;
    return kind ? { kind, deviceId } : null;
  }
  if (plugin.startsWith("app_server_")) {
    const id = plugin.slice("app_server_".length);
    const item = (
      await new PluginStore(access.database).inventoryPage(caller.userId, {
        serverProviderId: id,
        limit: 1,
      })
    ).items[0];
    const row = item?.installations.find((i) => serverProvider(item, i.installationId) === plugin);
    return item && row?.deviceId
      ? { kind: "plugin", pluginId: item.id, source: { kind: "device", deviceId: row.deviceId } }
      : null;
  }
  const pluginId = plugin;
  if (!pluginId) return null;
  const whole = { kind: "plugin", pluginId, source: { kind: "plugin" } } as const;
  const account = (accountId: string) => ({
    ...whole,
    source: { kind: "account" as const, accountId },
  });
  // A call that names an account is about that one alone, whatever it gives as its ID.
  const supplied =
    input && typeof input === "object" && "accountId" in input ? input.accountId : undefined;
  // Omitted, the person chose nothing for one account: what tells them apart is the agent's own list.
  const grant = callerLineage(caller)?.grant;
  const accounts =
    linked ??
    (grant &&
      pluginGrantResource(grant, { kind: "installed", pluginId })?.accounts?.map(
        ({ accountId }) => accountId,
      ));
  if (!accounts?.length) {
    // The person is asked about no plugin for an account it doesn't have.
    if (supplied !== undefined && (await access.decision(caller, whole, tool)).answer === "ask")
      throw accessUnavailable(whole);
    return whole;
  }
  if (supplied !== undefined) {
    const named = accounts.find((id) => id === supplied);
    if (!named) throw accessUnavailable(whole);
    return account(named);
  }
  const choices = await Promise.all(
    accounts.map(async (id) => ({
      id,
      decision: await access.decision(caller, account(id), tool),
    })),
  );
  if (choices.some((c) => c.decision.answer === "allow")) return null;
  const asks = choices.filter((c) => c.decision.answer === "ask");
  if (asks.length === 1) return account(asks[0]!.id);
  if (asks.length > 1)
    throw new OpensteerError({
      code: "bad_request",
      message: nameOneAccount(asks.map(({ id }) => id)),
    });
  // One that asks first where nobody can be asked says so.
  const unasked = choices.find(({ decision }) => "blocked" in decision);
  if (unasked) return account(unasked.id);
  // None can serve. The remaining app-bound target follows the plugin itself.
  // An unnamed, refused link must never appear in a caller's error.
  return whole;
}
