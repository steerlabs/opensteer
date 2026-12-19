import {
  AgentConnectionIdSchema,
  builtinPluginUpdate,
  DeviceFactsSchema,
  emptyDeviceFacts,
  toolScopeOf,
  deviceReachRule,
  type AgentGrant,
  type UserId,
} from "@opensteer/core";
import {
  AgentConnectionStore,
  allowsAllApps,
  devicePlugins,
  deviceRules,
  ruledDevice,
  thingDecision,
  thingDefinitionId,
  reachesAccessTarget,
  type DatabaseSchema,
} from "@opensteer/database";
import {
  AccessViewSchema,
  type AccessView,
  type AccessTarget,
  type AccessPluginView,
} from "@opensteer/protocol";
import { sql, type Kysely } from "kysely";
import { pluginAccessView } from "./plugin-access-view.js";

export async function accessView(
  database: Kysely<DatabaseSchema>,
  owner: UserId,
  grant: AgentGrant | null = null,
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
        .selectFrom("integrationConnections")
        .selectAll()
        .where("ownerUserId", "=", owner)
        .where("connectionKind", "=", "computer")
        .where("status", "!=", "revoked")
        .orderBy("id")
        .execute();
      const agents =
        grant?.scope === "selected"
          ? []
          : (await new AgentConnectionStore(tx).list(owner)).slice(0, 200);
      // A Mac always has apps to control. Another computer has them once its Runner says so.
      const drivers = await tx
        .selectFrom("deviceDrivers")
        .innerJoin("runners", "runners.id", "deviceDrivers.runnerId")
        .select(["deviceDrivers.deviceId", "runners.capabilities"])
        .where("deviceDrivers.role", "=", "self")
        .where("deviceDrivers.detachedAt", "is", null)
        .where(sql<boolean>`runners.module_descriptors ? 'integrations'`)
        .execute();
      const computerUse = new Map(drivers.map((row) => [row.deviceId, row.capabilities]));
      const reaches = (target: AccessTarget) => reachesAccessTarget(grant, target, rows);
      const also = (target: AccessTarget) =>
        agents
          .filter((a) => a.grant && reachesAccessTarget(a.grant, target, rows))
          .map((a) => ({
            connectionId: AgentConnectionIdSchema.parse(a.id),
            name: a.label,
            everything: a.grant?.scope === "everything",
          }));
      const plugins = new Map<string, AccessPluginView>();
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
          r.computerApp && r.computerRule && reaches({ kind: "app", deviceId, app: r.computerApp })
            ? [{ app: r.computerApp, rule: r.computerRule }]
            : [],
        );
        const screenId = thingDefinitionId({ kind: "screen" }, platform);
        const screenRule =
          local.find((r) => r.integrationDefinitionId === screenId)?.computerRule ?? null;
        const screen =
          phone && reaches({ kind: "screen", deviceId })
            ? { decision: thingDecision(ruled, platform, screenId, screenRule), own: screenRule }
            : null;
        const { permissions } = DeviceFactsSchema.safeParse(d.facts).data ?? emptyDeviceFacts;
        const ids: string[] = [];
        for (const def of devicePlugins(platform)) {
          const source = { kind: "device" as const, deviceId };
          const target = { kind: "plugin" as const, pluginId: def.id, source };
          if (!reaches(target)) continue;
          ids.push(def.id);
          // The connection remains this built-in's installation. Grants and the Messages
          // channel share its identity and the access compiler owns its rule.
          const row = local.find((r) => r.integrationDefinitionId === def.id);
          const own = row?.computerRule ?? null;
          const plugin: AccessPluginView = plugins.get(def.id) ?? {
            pluginId: def.id,
            name: def.name,
            icon: null,
            fromDevice: true,
            revision,
            sources: [],
            tools: [],
          };
          plugin.tools ??= [];
          const capable = computerUse.get(deviceId)?.includes("builtin-plugins-v1");
          for (const op of capable ? (row?.builtinOperations ?? []) : []) {
            const existing = plugin.tools.find((tool) => tool.name === op.name);
            if (existing) {
              if (op.effect === "write") existing.readOnly = false;
              continue;
            }
            plugin.tools.push({
              name: op.name,
              title: op.title,
              readOnly: op.effect === "read",
            });
          }
          const permission =
            def.id === "apple-calendar"
              ? permissions.calendars
              : def.id === "apple-messages"
                ? permissions["full-disk-access"]
                : Object.entries(permissions).find(([key]) => def.id.endsWith(key))?.[1];
          plugin.sources.push({
            source,
            name,
            grantTarget: row ? { kind: "device-account", integrationConnectionId: row.id } : null,
            own,
            decision: thingDecision(ruled, platform, def.id, own),
            tools: toolScopeOf(row?.computerAccess ?? "read-write", row?.computerTools),
            needs: !capable
              ? { kind: "update", title: builtinPluginUpdate(platform), detail: null }
              : permission && permission !== "granted"
                ? { kind: "permission", title: `Allow ${def.name} on ${name}`, detail: null }
                : null,
            agents: also(target),
          });
          plugins.set(def.id, plugin);
        }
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
        // What macOS still asks for before agents can use the apps allowed here.
        const missing =
          platform === "macos" && apps && apps.rule !== "refuse"
            ? [
                ["screen-recording", "Screen Recording"] as const,
                ["accessibility", "Accessibility"] as const,
              ].flatMap(([key, title]) =>
                permissions[key] && permissions[key] !== "granted" ? [title] : [],
              )
            : [];
        const needs = missing.length
          ? {
              title: "Finish Computer Use setup",
              detail: `Needs ${missing.join(" and ")} on ${name}`,
            }
          : null;
        if (!apps && !files && !screen && !ids.length && !reaches(device)) continue;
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
            Number(Boolean(screen?.own)) +
            local.filter(
              (r) =>
                ids.includes(r.integrationDefinitionId ?? "") &&
                (r.computerRule || r.computerTools || r.computerAccess === "read"),
            ).length,
          apps,
          files,
          screen,
          plugins: ids,
          needs,
          agents: also(device),
        });
      }
      return AccessViewSchema.parse({
        devices: result,
        plugins: [...plugins.values(), ...(await pluginAccessView(tx, owner, grant))],
      });
    });
}
