import {
  AgentConnectionIdSchema,
  deviceFeaturePermission,
  deviceFeatures,
  DeviceFactsSchema,
  toolScopeOf,
  deviceReachRule,
  type AgentGrant,
  type UserId,
} from "@opensteer/core";
import {
  AgentConnectionStore,
  allowsAllApps,
  deviceDefinition,
  deviceRules,
  hasFeature,
  ruledDevice,
  thingDecision,
  reachesAccessTarget,
  type DatabaseSchema,
} from "@opensteer/database";
import { getDeviceDefinition } from "@opensteer/integration-catalog/devices";
import { isComputerAppDefinition } from "@opensteer/integration-core/computer-app";
import { AccessViewSchema, type AccessView, type AccessTarget } from "@opensteer/protocol";
import { sql, type Kysely } from "kysely";
import type { PluginUpdater } from "../plugins/plugin-updater.js";
import { pluginAccessView } from "./plugin-access-view.js";

export async function accessView(
  database: Kysely<DatabaseSchema>,
  owner: UserId,
  grant: AgentGrant | null = null,
  catalog?: Pick<PluginUpdater, "standing">,
): Promise<AccessView> {
  return database
    .transaction()
    .setIsolationLevel("repeatable read")
    .execute(async (tx) => {
      const devices = await tx
        .selectFrom("devices")
        .selectAll()
        .where("removedAt", "is", null)
        .where((eb) => eb.or([eb("ownerUserId", "=", owner), eb("kind", "=", "home")]))
        .orderBy("createdAt")
        .limit(200)
        .execute();
      const rows = await tx
        .selectFrom("deviceRules")
        .selectAll()
        // Empty until a Home has its first device: `in ()` is not SQL.
        .where(sql<boolean>`device_id = any(${devices.map(({ id }) => id)}::text[])`)
        .orderBy("thing")
        .execute();
      const agents =
        grant?.scope === "selected"
          ? []
          : (await new AgentConnectionStore(tx).list(owner)).slice(0, 200);
      // A Mac always has apps to control. Another computer has them once its Runner says so.
      const drivers = await tx
        .selectFrom("deviceDrivers")
        .innerJoin("runners", "runners.id", "deviceDrivers.runnerId")
        .select("deviceDrivers.deviceId")
        .where("deviceDrivers.role", "=", "self")
        .where("deviceDrivers.detachedAt", "is", null)
        .where(sql<boolean>`runners.module_descriptors ? 'integrations'`)
        .execute();
      const computerUse = new Set(drivers.map((row) => row.deviceId));
      const reaches = (target: AccessTarget) => reachesAccessTarget(grant, target, rows);
      const also = (target: AccessTarget) =>
        agents
          .filter((a) => a.grant && reachesAccessTarget(a.grant, target, rows))
          .map((a) => ({
            connectionId: AgentConnectionIdSchema.parse(a.id),
            name: a.label,
            everything: a.grant?.scope === "everything",
          }));
      const result: AccessView["devices"] = [];
      for (const d of devices) {
        const { id: deviceId, name, platform } = d;
        const device = { kind: "device" as const, deviceId };
        const main = d.kind === "home";
        // `agent-phone` is retired but stays readable on rows written before unified phones.
        const phone = d.kind === "phone" || d.kind === "agent-phone";
        const ruled = ruledDevice(d.accessPolicy);
        const rules = deviceRules(d.accessPolicy);
        const revision = String(d.accessPolicyRevision);
        const local = rows.filter((r) => r.deviceId === deviceId);
        const set = local.flatMap((r) =>
          r.app && r.rule && reaches({ kind: "app", deviceId, app: r.app })
            ? [{ app: r.app, rule: r.rule }]
            : [],
        );
        const facts = DeviceFactsSchema.safeParse(d.facts).data;
        const features = (phone ? deviceFeatures : []).flatMap((kind) => {
          if (!hasFeature(platform, kind) || !reaches({ kind, deviceId })) return [];
          const row = local.find((r) => r.thing === kind);
          const definition = getDeviceDefinition(deviceDefinition(kind, platform));
          const operations =
            definition && isComputerAppDefinition(definition) ? definition.config.operations : [];
          const permission = deviceFeaturePermission[kind];
          return [
            {
              kind,
              own: row?.rule ?? null,
              decision: thingDecision(
                ruled,
                platform,
                deviceDefinition(kind, platform),
                row?.rule ?? null,
              ),
              tools: toolScopeOf(row?.access ?? "read-write", row?.tools),
              offers: operations.map(({ name, title, effect }) => ({
                name,
                title,
                readOnly: effect === "read",
              })),
              system: (permission && facts?.permissions[permission]) ?? null,
            },
          ];
        });
        const appsRule = deviceReachRule(ruled, "apps");
        const apps =
          !phone &&
          (platform === "macos" || computerUse.has(deviceId) || set.length) &&
          (set.length || reaches({ kind: "apps", deviceId }))
            ? {
                rule:
                  appsRule === "allow" && !allowsAllApps(platform) ? ("ask" as const) : appsRule,
                own: rules.apps ?? null,
                canAllowAll: allowsAllApps(platform),
                set,
              }
            : null;
        const files =
          !phone && reaches({ kind: "files", deviceId })
            ? {
                rule: main ? ("allow" as const) : deviceReachRule(ruled, "files"),
                own: main ? null : (rules.files ?? null),
                alwaysOn: main,
                folders: d.accessPolicy.shares,
                runTasks: main || rules.kept.runTasks,
              }
            : null;
        if (!apps && !files && !features.length && !reaches(device)) continue;
        result.push({
          deviceId,
          name,
          platform: platform ?? "unknown",
          main,
          revision,
          access: ruled.off ? "none" : rules.preset,
          changed:
            Number(Boolean(apps?.own)) +
            Number(Boolean(files?.own)) +
            set.length +
            features.filter(({ own, tools }) => own || tools.kind !== "all").length,
          apps,
          files,
          features,
          agents: also(device),
        });
      }
      return AccessViewSchema.parse({
        devices: result,
        plugins: await pluginAccessView(tx, owner, grant, catalog),
      });
    });
}
