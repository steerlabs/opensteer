import type { UiPlatform } from "@opensteer/protocol";
export { selectableBuild, interfaceChoice } from "@opensteer/protocol";
import type { HostClient } from "./client.js";
import { mutationIdempotencyKey } from "./host-session-client.js";

export const interfaceChangeScope = {
  mobile: "This changes the sidebar on all your connected phones. Desktop and web stay the same.",
} as const;

export async function selectInterface(
  client: Pick<HostClient, "dispatch">,
  platform: UiPlatform,
  expectedActiveBuildId: string | null,
  buildId: string | null,
) {
  const result = await client.dispatch({
    type: "ui.activate",
    platform,
    buildId,
    expectedActiveBuildId,
    idempotencyKey: mutationIdempotencyKey("ui-activate"),
  });
  if (result.type !== "ui.activate") throw new Error("The interface switch was not confirmed.");
  return result.active;
}
