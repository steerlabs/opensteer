import { reviewableBuild, type UiPlatform, type UiPlatformState } from "@opensteer/protocol";
export { reviewableBuild, interfaceReviewChoice } from "@opensteer/protocol";
import type { HostClient } from "./client.js";
import { mutationIdempotencyKey } from "./host-session-client.js";

export const interfaceChangeScope = {
  web: "This changes Opensteer on desktop and web. Your phone sidebar stays the same.",
  mobile: "This changes the sidebar on all your connected phones. Desktop and web stay the same.",
} as const;

export function interfaceDraft(state: UiPlatformState, taskId?: string) {
  return state.builds.find(
    (build) =>
      build.draft && (!taskId || build.review?.taskId === taskId) && reviewableBuild(build, state),
  );
}

export async function selectInterface(
  client: Pick<HostClient, "dispatch">,
  platform: UiPlatform,
  expectedActiveBuildId: string | null | undefined,
  buildId: string | null,
) {
  const result = await client.dispatch({
    type: "ui.activate",
    platform,
    buildId,
    ...(expectedActiveBuildId === undefined ? {} : { expectedActiveBuildId }),
    idempotencyKey: mutationIdempotencyKey("ui-activate"),
  });
  if (result.type !== "ui.activate") throw new Error("The interface switch was not confirmed.");
  return result.active;
}

export async function startInterfaceUpdate(
  client: Pick<HostClient, "dispatch">,
  buildId: string,
  request?: string,
) {
  const result = await client.dispatch({
    type: "ui.update",
    platform: "web",
    expectedActiveBuildId: buildId,
    ...(request ? { request } : {}),
    idempotencyKey: mutationIdempotencyKey("ui-update"),
  });
  if (result.type !== "ui.update") throw new Error("Opensteer did not confirm the update task.");
  return result.taskId;
}
