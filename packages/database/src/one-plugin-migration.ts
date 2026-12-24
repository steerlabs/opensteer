import { randomUUID } from "node:crypto";
import {
  AgentGrantSchema,
  deviceThingKey,
  DeviceThingSchema,
  parseStoredDesktopAppIdentity,
  type AgentGrant,
  type AgentGrantTarget,
  type PluginSource,
  type UserId,
} from "@opensteer/core";
import { createIntegrationId } from "@opensteer/integration-core/ids";
import { localToolMaterial } from "@opensteer/integration-core/tool-schemas";
import { sql, type Transaction } from "kysely";
import type { DatabaseSchema } from "./schema.js";
import { setPluginAuthor } from "./plugin-store.js";
import { PluginServerStore, type PluginServerDescriptor } from "./plugin-server-store.js";
import { arrivingRule, ruledTools } from "./plugin-rule-store.js";
import { jsonValue } from "./store-primitives.js";

export const onePluginMigrationName = "0262_one_plugin_system_contract";
export const apps = [
  "apple-messages",
  "apple-calendar",
  "apple-contacts",
  "apple-reminders",
] as const;
type App = (typeof apps)[number];
type Server = Extract<PluginServerDescriptor, { kind: "app" }>;
export type DefaultPluginDocuments = Record<
  App,
  {
    readonly digest: string;
    readonly package: { readonly name: string; readonly description?: string };
    readonly server: Omit<Server, "tools" | "permissions">;
    readonly tools: Server["tools"];
    readonly permissions: Server["permissions"];
  }
>;
type Tx = Transaction<DatabaseSchema>;
type Mapping = {
  owner: UserId;
  target: AgentGrantTarget;
  definition: string | null;
  serverId?: string;
};
type OldResource = {
  kind: string;
  approvalId?: string;
  deviceId?: string;
  app?: { kind: string; bundleId?: string; teamId?: string | null; definitionId?: string };
  target?: { kind: string; integrationConnectionId?: string };
  access?: string;
  tools?: string[];
};
function translate(row: OldResource | null, owner: UserId, targets: Map<string, Mapping>) {
  const id =
    row?.kind === "computer-app"
      ? row.approvalId
      : row?.target?.kind === "device-account"
        ? row.target.integrationConnectionId
        : undefined;
  if (!row || typeof id !== "string") return { target: row };
  const mapping = targets.get(id.toLowerCase());
  if (!mapping || mapping.owner !== owner) return null;
  const { target } = mapping;
  if (row.kind === "computer-app") {
    if (target.kind !== "device-thing" || row.deviceId !== target.deviceId) return null;
    if (row.app?.kind === "phone-screen")
      return row.app.definitionId === mapping.definition && target.thing === "screen"
        ? mapping
        : null;
    if (
      row.app?.kind !== "mac-app" ||
      !target.app ||
      !("bundleId" in target.app) ||
      target.app.teamId !== row.app.teamId ||
      target.app.bundleId.toLowerCase() !== String(row.app.bundleId).toLowerCase()
    )
      return null;
  } else if (target.kind === "device-thing" && (target.app || target.thing === "screen"))
    return null;
  return mapping;
}

async function rewriteTargets(tx: Tx, targets: Map<string, Mapping>) {
  const agents = await tx
    .selectFrom("agentConnections")
    .select(["id", "userId", "grant", "bridgeSenders"])
    .where(sql<boolean>`"grant"->>'scope'='selected'`)
    .execute();
  for (const agent of agents) {
    const grant = agent.grant as unknown as {
      tasks?: boolean;
      resources?: (OldResource | null)[];
      files?: string[];
    };
    // A chat anyone may speak in lends plugins alone: nothing on a phone, nor a computer's files.
    const open = agent.bridgeSenders === "anyone";
    const old = Array.isArray(grant.resources) ? grant.resources : [];
    const resources = old.flatMap((row): unknown[] => {
      const held = translate(row, agent.userId, targets);
      if (!held || (open && held.target?.kind !== "plugin")) return [];
      if (!row || held.target === row) return [row];
      return [
        {
          ...held.target,
          access: row.kind === "computer-app" ? "read-write" : row.access,
          tools: row.tools,
        },
      ];
    });
    const moved = AgentGrantSchema.safeParse({
      ...grant,
      resources,
      files: open ? undefined : grant.files,
    });
    // One no Home could read any more, such as an ended agent's from long ago, gives nothing. It
    // never stops the Home from starting.
    const next: AgentGrant = moved.success
      ? moved.data
      : { scope: "selected", tasks: grant.tasks === true, resources: [] };
    await tx
      .updateTable("agentConnections")
      .set({ grant: jsonValue(next) })
      .where("id", "=", agent.id)
      .execute();
  }
  const operations = await tx
    .selectFrom("agentOperations")
    .select(["id", "userId", "target"])
    .where(
      sql<boolean>`target#>>'{grant,kind}'='computer-app' or target#>>'{grant,target,kind}'='device-account'`,
    )
    .execute();
  for (const op of operations) {
    const mapping = translate(op.target.grant as unknown as OldResource, op.userId, targets);
    const target = {
      ...op.target,
      grant: mapping?.target ?? { kind: "device" },
      ...(mapping && "serverId" in mapping && mapping.serverId
        ? { serverId: mapping.serverId }
        : {}),
    };
    await sql`update agent_operations set target=${jsonValue(target)} where id=${op.id}`.execute(
      tx,
    );
  }
  await sql`update requests r set agent_operation=jsonb_set(r.agent_operation,'{target}',o.target)
 from agent_operations o where o.request_id=r.id and r.agent_operation is not null`.execute(tx);
}

async function install(tx: Tx, owner: UserId, key: App, doc: DefaultPluginDocuments[App]) {
  const pluginId = "app_" + randomUUID();
  const source = { origin: "catalog", id: key, installed: { version: 1, digest: doc.digest } };
  const server: Server = { ...doc.server, tools: doc.tools, permissions: doc.permissions };
  if (server.launch.bundleId !== "com.opensteer.plugin." + key)
    throw new Error("Mismatched default Mac app: " + key);
  await sql`insert into plugins(id,owner_id,name,description,source,latest_version,active_version,activation_generation,created_at,updated_at)
 values(${pluginId},${owner},${doc.package.name},${doc.package.description ?? null},${jsonValue(source)},1,1,1,now(),now())`.execute(
    tx,
  );
  await sql`insert into plugin_versions(plugin_id,version,server,package_manifest,created_at)
 values(${pluginId},1,${jsonValue(server)},${jsonValue(doc.package)},now())`.execute(tx);
  await setPluginAuthor(tx, owner, pluginId, 1, "catalog");
  await sql`update personal_settings set default_plugins=default_plugins||jsonb_build_object(${key}::text,${pluginId}::text) where owner_id=${owner}`.execute(
    tx,
  );
  return pluginId;
}

/**
 * What the Home had installed from the catalog before it recorded so: the document the engine
 * copied, as the version the catalog wrote. A plugin without both is the person's own.
 *
 * The version that runs is the catalog's while it is the one that was installed, a plugin
 * Opensteer shipped with the Home included. Any other, and one nobody can tell of, is an agent's.
 */
async function recordCatalogInstalls(tx: Tx) {
  const {
    rows: [engine],
  } = await sql<{ present: boolean }>`
 select to_regclass('plugin_engine.plugin_engine_apps') is not null as present`.execute(tx);
  const { rows } = await sql<{
    id: string;
    listed: string | null;
    copied: { reference: string; sha256?: string } | null;
    version: number | null;
  }>`select p.id,p.source->>'id' as listed,
 ${engine?.present ? sql`(select copied_from from plugin_engine.plugin_engine_apps where id=p.id)` : sql`null::jsonb`} as copied,
 (select max(author.key::int) from plugin_agent_settings s cross join lateral jsonb_each_text(s.version_authors) author
 where s.plugin_id=p.id and s.owner_user_id=p.owner_id and author.value='catalog' and author.key~'^[0-9]{1,9}$') as version
 from plugins p where p.source->>'origin'='catalog' and not p.source ? 'installed'`.execute(tx);
  for (const { id, listed, copied, version } of rows) {
    const key =
      listed ?? /\/apps\/([^/]+?)(?:\/[0-9a-f]{64})?\.json$/u.exec(copied?.reference ?? "")?.[1];
    const source: PluginSource =
      key && copied?.sha256 && version
        ? {
            origin: "catalog",
            // The catalog lists the iCloud one under its own name, now that a Mac has a Calendar.
            id: key === "apple-calendar" ? "icloud-calendar" : key,
            installed: { version, digest: copied.sha256 },
          }
        : { origin: "agent" };
    await sql`update plugins set source=${jsonValue(source)} where id=${id}`.execute(tx);
  }
  await sql`update plugin_agent_settings s set author=written.by,
 version_authors=s.version_authors||jsonb_build_object(p.active_version::text,written.by)
 from plugins p cross join lateral (select case when p.source->>'origin'='catalog'
 and p.source#>>'{installed,version}'=p.active_version::text then 'catalog' else 'agent' end as by) written
 where p.id=s.plugin_id and p.owner_id=s.owner_user_id and p.active_version is not null`.execute(
    tx,
  );
}

/** Runs under the migration transaction. Installed servers are adjusted before creating Mac defaults. */
export async function applyOnePluginSystem(tx: Tx, documents?: DefaultPluginDocuments) {
  await sql`
 set constraints all immediate;
 alter table plugin_servers add column suspended boolean not null default false check(not suspended or retired);
 -- Uninstall cleared both the choices and the tool catalogue, even for a server with no tools.
 update plugin_servers p set suspended=true where p.retired and (
   p.access_rule is not null or p.access_level is not null or p.access_tools is not null or
   exists(select from plugin_server_tool_definitions d where d.installation_id=p.installation_id));
 alter table plugin_versions drop constraint plugin_versions_server_kind,
 add constraint plugin_versions_server_kind check(server is null or coalesce(server->>'kind' in ('start','launch','attach','app'),false));
 set constraints all deferred;
 create table device_rules(
   device_id text not null references devices(id),thing text not null,app jsonb,rule text check(rule in ('allow','ask','refuse')),
   access text not null check(access in ('read','read-write')), tools text[],updated_at timestamptz not null default now(),
   primary key(device_id,thing),check((app is not null)=(thing like 'app:%')));
 insert into plugin_agent_settings(owner_user_id,plugin_id,author,decision)
 select distinct setting.owner_user_id,p.id,'agent','refuse' from plugin_owner_settings setting join plugins p
 on p.id=setting.target->>'pluginId' and p.owner_id=setting.owner_user_id
 where setting.target->>'kind'='plugin' and not setting.enabled
 on conflict(owner_user_id,plugin_id) do update set decision='refuse',revision=plugin_agent_settings.revision+1;
 delete from plugin_owner_settings where target->>'kind'<>'skill';
 update requests set status='cancelled',resolved_at=now(),resolved_by=null,cancellation_reason='authority-revoked'
 where status='pending' and (kind in ('device.access','machine.full-disk-access')
 or settlement->'needs' @> '[{"kind":"switch"}]' or settlement->'needs' @> '[{"kind":"app-approval"}]'
 -- A Mac's Apple permissions were one helper's, which is gone: each is asked again for the plugin that needs it.
 or settlement->'needs' @> '[{"kind":"os-permission","messages":true}]'
 or (settlement->'needs' @> any(array['[{"permission":"automation"}]','[{"permission":"calendars"}]',
  '[{"permission":"contacts"}]','[{"permission":"reminders"}]']::jsonb[])
  and exists(select 1 from devices d where d.id=settlement->>'deviceId' and d.platform='macos')));
 update plugin_servers s set access_rule='allow' from device_drivers driver join devices d on d.id=driver.device_id
 where driver.runner_id=s.computer_id and driver.role='self' and driver.detached_at is null
 and not s.retired and s.access_rule is null and d.removed_at is null
 and d.access_policy->>'use' is distinct from 'false' and coalesce(d.access_policy#>>'{rules,preset}','ask')='ask'
 and not exists(select from plugin_agent_settings p where p.plugin_id=s.plugin_id and p.decision<>'allow');
 update plugins p set source=jsonb_build_object('origin','catalog','id',entry.key,'installed',entry.value-'pluginId')
 from personal_settings s cross join lateral jsonb_each(s.default_plugins) entry
 where p.id=entry.value->>'pluginId' and p.owner_id=s.owner_id;
 update plugins p set source=(p.source-'catalogId')||jsonb_build_object('id',p.source->>'catalogId')
 where source->>'origin'='catalog' and source ? 'catalogId';
 update plugins set source=(source-'origin')||'{"origin":"agent"}'::jsonb
 where source->>'origin' in ('files','default','import','package');
 update personal_settings s set default_plugins=coalesce((select jsonb_object_agg(entry.key,p.id)
 from jsonb_each(s.default_plugins) entry left join plugins p on p.id=entry.value->>'pluginId' and not p.deleting),'{}');
 update agent_operations set state='refused',outcome='refused',completed_at=now(),terminal_evidence_at=now(),updated_at=now(),
 decision=jsonb_build_object('by','refused','reason','authority','message','Access changed. Ask again.')
 where state in ('admitted','pending','approved') and handed_off_at is null
 and (target#>>'{grant,kind}'='computer-app' or target#>>'{grant,target,kind}'='device-account');
 update requests set status='cancelled',resolved_at=now(),resolved_by=null,cancellation_reason='authority-revoked'
 where status='pending' and (kind in ('integration.access','computer.app.access') or agent_operation#>>'{target,grant,kind}'='computer-app'
 or agent_operation#>>'{target,grant,target,kind}'='device-account');
 -- Until now only what a call needed named whom else it covers.
 update requests set command=command||'{"fromCall":true}'
 where status='pending' and command->>'type'='access.set' and command->'alsoCovers' is not null;
 `.execute(tx);
  await recordCatalogInstalls(tx);
  const rows = await tx
    .withTables<import("./schema.js").PrePluginTables>()
    .selectFrom("integrationConnections as c")
    // An older row names its device by its Runner alone, which has the same ID.
    .innerJoin("devices as d", (join) =>
      join.on(sql<boolean>`d.id = coalesce(c.device_id, c.runner_id)`),
    )
    .selectAll("c")
    .select(["d.platform", "d.id as targetId"])
    .where("c.connectionKind", "=", "computer")
    .where((eb) =>
      eb.or([
        eb("d.ownerKind", "=", "deployment"),
        eb("d.ownerUserId", "=", eb.ref("c.ownerUserId")),
      ]),
    )
    .where("d.removedAt", "is", null)
    .where("c.status", "!=", "revoked")
    .execute();
  const targets = new Map<string, Mapping>();
  const installed = new Map<string, string>();
  for (const row of rows) {
    const deviceId = row.targetId,
      owner = row.ownerUserId,
      definition = row.integrationDefinitionId;
    if (row.computerApp || row.platform === "ios" || row.platform === "android") {
      const app = parseStoredDesktopAppIdentity(row.computerApp);
      const thing = app
        ? deviceThingKey(app)
        : DeviceThingSchema.safeParse(
            definition === "android-phone"
              ? "screen"
              : definition?.replace(/^(iphone|apple)-/u, ""),
          ).data;
      // Nothing answers to it any more, so there is nothing left to choose about.
      if (!thing) continue;
      if (row.computerRule !== null || row.computerTools !== null || row.computerAccess === "read")
        await tx
          .insertInto("deviceRules")
          .values({
            deviceId,
            thing,
            app: app ? jsonValue(app) : null,
            rule: row.computerRule,
            access: row.computerAccess ?? "read",
            tools: row.computerTools,
            updatedAt: row.updatedAt,
          })
          .execute();
      targets.set(row.id.toLowerCase(), {
        owner,
        definition,
        target: { kind: "device-thing", deviceId, thing, ...(app ? { app } : {}) },
      });
    }
  }
  const macs = await tx
    .selectFrom("devices as d")
    .innerJoin("deviceDrivers as driver", "driver.deviceId", "d.id")
    .innerJoin("runners as r", "r.id", "driver.runnerId")
    .innerJoin("personalSettings as home", (join) => join.on("home.singletonKey", "=", "personal"))
    .where("d.platform", "=", "macos")
    .where("d.removedAt", "is", null)
    .where("driver.role", "=", "self")
    .where("driver.detachedAt", "is", null)
    .where("r.revokedAt", "is", null)
    .where((eb) =>
      eb.or([
        eb("d.ownerKind", "=", "deployment"),
        eb("d.ownerUserId", "=", eb.ref("home.ownerId")),
      ]),
    )
    .select(["d.id as deviceId", "driver.runnerId as selfId", "home.ownerId"])
    .orderBy("d.id")
    .execute();
  // Phones also used apple-calendar and similar IDs. Only a Mac getting a copy counts.
  const participating = new Set(macs.map((mac) => mac.deviceId));
  const choices = Map.groupBy(
    rows.filter((row) => participating.has(row.targetId)),
    (row) => row.integrationDefinitionId,
  );
  for (const mac of macs) {
    const { deviceId, ownerId: owner } = mac;
    for (const key of apps) {
      const doc = documents?.[key];
      if (!doc) throw new Error("Missing bundled plugin document for " + key);
      const pluginId = installed.get(owner + key) ?? (await install(tx, owner, key, doc));
      installed.set(owner + key, pluginId);
      const saved = (choices.get(key) ?? []).filter((r) => r.ownerUserId === owner);
      const row = saved.find((r) => r.targetId === deviceId);
      const rule = (r?: (typeof rows)[number]) => ({
        accessRule: r?.computerRule ?? null,
        accessLevel: r?.computerAccess ?? null,
        accessTools: r?.computerTools ?? null,
      });
      const tools = localToolMaterial(doc.tools);
      const installationId = row?.id ?? createIntegrationId("connection");
      const placement = await tx
        .insertInto("pluginServers")
        .values({
          pluginId,
          installationId,
          computerId: mac.selfId,
          version: 1,
          generation: 1,
          generationFloor: 1,
          port: null,
          desiredState: "running",
          lastError: null,
          staged: null,
          retired: false,
          // A Mac that never had it is a further computer, like one it is added to later.
          ...(row
            ? rule(row)
            : await arrivingRule(tx, {
                copies: saved.map(rule),
                from: { ...rule(), computerId: mac.selfId },
                computerId: mac.selfId,
                tools: ruledTools(tools),
              })),
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await new PluginServerStore(tx).replaceTools(tx, placement, installationId, {
        definitions: {},
        tools,
      });
      if (row)
        targets.set(row.id.toLowerCase(), {
          owner,
          definition: key,
          serverId: installationId,
          target: { kind: "plugin", target: { kind: "installed", pluginId, deviceId } },
        });
    }
  }
  await rewriteTargets(tx, targets);
  await finishCutover(tx);
  await renameQuestions(tx, [...targets.values()]);
}

/**
 * A question about what came with a device names the plugin, or the phone's feature, it is now. The
 * waiting ones have ended by now. Who asked reads that, as of any other: a question about a thing the
 * Home does not have reads as one that was never there.
 */
async function renameQuestions(tx: Tx, things: readonly Mapping[]) {
  const { rows } = await sql<{
    id: string;
    owner: UserId;
    change: { pluginId: string; source: { deviceId: string } };
  }>`select id,requested_by as owner,command#>'{command,change}' as change from requests
 where command->>'type'='access.set' and command#>>'{command,change,kind}'='plugin'
 and command#>>'{command,change,source,kind}'='device'`.execute(tx);
  for (const { id, owner, change } of rows) {
    const { pluginId, source, ...choice } = change;
    const now = things
      .filter((thing) => thing.owner === owner && thing.definition === pluginId)
      .flatMap(({ target }): object[] =>
        target.kind === "plugin" && target.target.deviceId === source.deviceId
          ? [{ ...change, pluginId: target.target.pluginId }]
          : target.kind === "device-thing" && target.deviceId === source.deviceId
            ? [{ ...choice, kind: target.thing, deviceId: target.deviceId }]
            : [],
      )[0];
    if (!now) continue;
    await sql`update requests set command=jsonb_set(command,'{command,change}',${jsonValue(now)})
 where id=${id}`.execute(tx);
  }
}

async function finishCutover(tx: Tx) {
  await sql`
 set constraints all immediate;
 -- What a waiting question names is another plugin now, with an ID of its own: it is asked again.
 update requests set status='cancelled',resolved_at=now(),resolved_by=null,cancellation_reason='authority-revoked'
 where status='pending' and command->>'type'='access.set' and command#>>'{command,change,kind}'='plugin'
 and not exists(select from plugins p where p.id=requests.command#>>'{command,change,pluginId}');
 -- As the Home ends one: what waited on it is told, an answer on its way fails, and nothing counts it.
 create temp table ended_requests on commit drop as select id,originating_thread_id as thread_id,response_command_id as answer_id
 from requests where status='cancelled' and cancellation_reason='authority-revoked' and resolved_at=now();
 insert into request_continuations(request_id,status,created_at,updated_at)
 select r.id,'waiting',now(),now() from requests r join ended_requests using(id)
 where r.mode='durable' and r.command->>'resumeTask' is distinct from 'false' and r.originating_connection_id is null
 on conflict(request_id) do nothing;
 update commands set status='failed',updated_at=now(),
 last_error='{"message":"The Request was cancelled before its response completed"}'
 where type='request.respond' and status in ('pending','dispatched','unknown') and id in (select answer_id from ended_requests);
 update requests set response_command_id=null where response_command_id is not null and id in (select id from ended_requests);
 delete from personal_attention where kind='request' and request_id in (select id from ended_requests);
 update threads t set pending_request_count=(select count(*)::int from requests r where r.originating_thread_id=t.id and r.status='pending')
 where t.id in (select thread_id from ended_requests);
 update client_sync_state set epoch=gen_random_uuid(),
 pending_request_count=(select count(*)::int from personal_attention where kind='request')
 where exists(select from ended_requests);
 drop table ended_requests;
 drop function opensteer_bump_all_integration_authority() cascade;
 drop function opensteer_bump_integration_owner_authority() cascade;
 drop table integration_request_details,integration_grants,integration_tool_definitions,integration_tools,
 integration_authority_pending,integration_authority_generations,computer_app_setup_requests;
 drop function opensteer_flush_integration_authority();
 drop trigger plugin_placement_check on devices;
 drop trigger plugin_placement_check on runners;
 drop trigger plugin_placement_check on device_drivers;
 drop function opensteer_queue_plugin_placement_check();
 -- Losing the computer ends even a suspended copy. Keep the generation and stop evidence.
create or replace function opensteer_flush_plugin_placement_checks() returns void
language plpgsql set search_path = public, pg_catalog as $$
begin
  with locked as materialized (
    select placement.installation_id, affected.retire_active, affected.fence_stage
    from plugin_servers placement join plugins plugin on plugin.id = placement.plugin_id
    cross join lateral (
      select bool_or(target.kind = 'active') as retire_active,
        bool_or(target.kind = 'staged') as fence_stage
      from (values ('active', case when not placement.retired or placement.suspended then placement.computer_id end),
        ('staged', case when not coalesce((placement.staged->>'fenced')::boolean, false)
          then placement.staged->>'computerId' end)) target(kind, computer_id)
      where target.computer_id is not null and not exists (
        select 1 from runners runner join device_drivers driver on driver.runner_id = runner.id
        join devices device on device.id = driver.device_id
        where runner.id = target.computer_id and runner.revoked_at is null and driver.role = 'self'
          and driver.detached_at is null and device.removed_at is null
          and (device.owner_kind = 'deployment' or device.owner_user_id = plugin.owner_id)
      )
    ) affected
    where affected.retire_active or affected.fence_stage
    order by placement.plugin_id, placement.installation_id for no key update of placement
  )
  update plugin_servers placement set
    desired_state = case when locked.retire_active then 'stopped' else placement.desired_state end,
    retired = placement.retired or coalesce(locked.retire_active, false),
    suspended = case when locked.retire_active then false else placement.suspended end,
    access_rule = case when not locked.retire_active then placement.access_rule end,
    access_level = case when not locked.retire_active then placement.access_level end,
    access_tools = case when not locked.retire_active then placement.access_tools end,
    staged = case when locked.fence_stage then placement.staged || '{"fenced":true}'::jsonb
      else placement.staged end
  from locked where placement.installation_id = locked.installation_id;
end $$;
 -- Also forget the choices of computers already gone before this upgrade.
 select opensteer_flush_plugin_placement_checks();
 create function opensteer_check_plugin_placement() returns trigger language plpgsql set search_path=public,pg_catalog as $$
 begin
 perform opensteer_flush_plugin_placement_checks();
 return null;
 end $$;
 create constraint trigger plugin_placement_check after update of revoked_at on runners
 deferrable initially deferred for each row when(old.revoked_at is distinct from new.revoked_at)
 execute function opensteer_check_plugin_placement();
 create constraint trigger plugin_placement_check after update of removed_at,owner_kind,owner_user_id on devices
 deferrable initially deferred for each row execute function opensteer_check_plugin_placement();
 create constraint trigger plugin_placement_check after delete or update of detached_at,runner_id,role,device_id on device_drivers
 deferrable initially deferred for each row when(old.role='self') execute function opensteer_check_plugin_placement();
 -- A record of a credential used for a connection that goes would hold it, and the Home, back.
 delete from credential_access_audit where connection_id in
 (select id from integration_connections where connection_kind<>'channel');
 delete from integration_connections where connection_kind<>'channel';
 alter table integration_connections rename to channel_connections;
 alter table channel_connections rename column source_connection_id to plugin_installation_id;
 alter table channel_connections drop column connection_kind,drop column computer_access,drop column computer_app,
 drop column computer_app_key,drop column computer_rule,drop column computer_tools,drop column builtin_operations,
 drop column computer_policy_revision,drop column integration_definition_id,drop column integration_server_id,
 drop column device_id;
 update channel_connections c set status='revoked',plugin_installation_id=null where plugin_installation_id is not null
 and not exists(select from plugin_servers s where s.installation_id=c.plugin_installation_id and not s.retired);

 drop table integration_servers,integration_installations;
 -- What nobody chose is not given: a connection says its grant.
 alter table agent_connections alter column "grant" drop default,
 drop constraint agent_connections_bridge,
 add constraint agent_connections_bridge check(
   (bridge_account_id is null or bridge_senders is not null)
   and (bridge_senders is null or bridge_account_id is not null or revoked_at is not null)
   and (bridge_account_id is not null or bridge_conversation_id is null)
   and (bridge_account_id is null or connected_at is null)
   -- Anyone in one named conversation holds tasks and plugins: nothing on a device, nor its files.
   and (bridge_account_id is null or bridge_senders is distinct from 'anyone'
     or (bridge_conversation_id is not null and "grant"->>'scope'='selected'
       and not jsonb_path_exists("grant",'$.resources[*] ? (@.kind != "plugin")')
       and not jsonb_path_exists("grant",'$.files[*]'))));
 set constraints all deferred;
 `.execute(tx);
}
