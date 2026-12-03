import type { AuthenticatedSession } from "@opensteer/core";
import type { OpensteerStore } from "@opensteer/database";
import type { HostApiServerContext } from "@opensteer/protocol";
import { describeSessionDevice } from "@opensteer/shared/sessionDevice";

/** A session imported from a sign-in link can still lack a device when a user answers. */
export async function recordPluginApprovalDevice(
  database: OpensteerStore["database"],
  session: AuthenticatedSession,
  headers: HostApiServerContext["headers"],
) {
  const unknown = describeSessionDevice(null).label;
  const agent = typeof headers["user-agent"] === "string" ? headers["user-agent"] : null;
  const device = describeSessionDevice(agent);
  const browser =
    typeof headers["sec-fetch-mode"] === "string" || typeof headers.origin === "string";
  if (device.label === unknown && !browser) return;
  await database
    .updateTable("authSessions")
    .set(
      device.label === unknown
        ? { deviceLabel: "Web browser", userAgent: null }
        : { deviceLabel: device.label, userAgent: agent },
    )
    .where("id", "=", session.id)
    .where("userId", "=", session.user.id)
    .where("deviceLabel", "=", unknown)
    .execute();
}
