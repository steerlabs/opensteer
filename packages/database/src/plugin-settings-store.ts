import {
  administrationCommand,
  type AdministrationCommandIdentity,
} from "./administration-command.js";
import {
  agentHomeSkillInventory,
  type AgentHomeSkillInventory,
} from "./agent-home-skill-inventory-store.js";
import { createId, OpensteerError, type UserId } from "@opensteer/core";
import {
  SkillEnabledSetCommandSchema,
  SkillEnabledSetResultSchema,
  type SkillEnabledSetCommand,
  type SkillView,
} from "@opensteer/protocol";
import { sql, type Kysely } from "kysely";
import { isDeepStrictEqual } from "node:util";
import type { DatabaseSchema } from "./schema.js";
import { requirePersonalOwner } from "./personal-settings-store.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import {
  findCommandByIdempotency,
  lockCommandIdempotency,
  principalIdForUser,
  idempotencyConflict,
  jsonValue,
} from "./store-primitives.js";

const skillKey = (name: string) => JSON.stringify(["skill", name]);

export type { AgentHomeSkillInventory } from "./agent-home-skill-inventory-store.js";

/** The skills in the agent home folder, each with the person's switch. */
export class PluginSettingsStore {
  private readonly database: Kysely<DatabaseSchema>;
  private readonly inventory: typeof agentHomeSkillInventory;

  constructor(database: Kysely<DatabaseSchema>, inventory = agentHomeSkillInventory) {
    this.database = database;
    this.inventory = inventory;
  }

  async affectedViewers(_input: {
    runnerId?: string;
    installationId?: string;
    pluginId?: string;
    requestId?: string;
  }): Promise<UserId[]> {
    return (await this.database.selectFrom("personalSettings").select("ownerId").execute()).map(
      (row) => row.ownerId,
    );
  }

  async skillPolicy(owner: UserId) {
    const settings = await this.#switches(owner);
    if (!settings.length) return undefined;
    return {
      revision: settings.reduce((sum, setting) => sum + setting.revision, 0),
      disabledFullNames: settings
        .flatMap(({ enabled, target }) => (enabled ? [] : [target.fullName]))
        .sort(),
    };
  }

  async skills(owner: UserId): Promise<SkillView[]> {
    const [settings, inventory] = await Promise.all([
      this.#switches(owner),
      this.inventory(this.database, owner),
    ]);
    return skillViews(inventory, settings);
  }

  async #switches(owner: UserId) {
    await requirePersonalOwner(this.database, owner);
    return this.database
      .selectFrom("pluginOwnerSettings")
      .selectAll()
      .where("ownerUserId", "=", owner)
      .execute();
  }

  async setEnabled(
    owner: UserId,
    input: SkillEnabledSetCommand,
    administration?: AdministrationCommandIdentity,
  ) {
    const command = SkillEnabledSetCommandSchema.parse(input);
    const { name } = command;
    return commitPersonalMutation(this.database, async (tx, mutation) => {
      mutation.bumpResource("plugin");
      await requirePersonalOwner(tx, owner);
      return administrationCommand(tx, administration, async () => {
        if (!administration) {
          await lockCommandIdempotency(tx, owner, command.idempotencyKey);
          const receipt = await findCommandByIdempotency(tx, owner, command.idempotencyKey);
          if (receipt) {
            const payload = receipt.payload;
            if (
              receipt.type !== command.type ||
              typeof payload !== "object" ||
              payload === null ||
              !("request" in payload) ||
              !isDeepStrictEqual(payload.request, command) ||
              !("saved" in payload)
            )
              throw idempotencyConflict(command.idempotencyKey);
            return SkillEnabledSetResultSchema.parse(payload.saved);
          }
        }
        const skill = (await new PluginSettingsStore(tx, this.inventory).skills(owner)).find(
          (row) => row.name === name,
        );
        if (!skill) throw new OpensteerError({ code: "not_found", message: "Skill not found" });
        if (skill.revision !== command.expectedRevision)
          throw new OpensteerError({
            code: "conflict",
            message: "This skill's setting changed; read it again",
          });
        const row = await tx
          .insertInto("pluginOwnerSettings")
          .values({
            ownerUserId: owner,
            targetKey: skillKey(name),
            target: { kind: "skill", fullName: name },
            enabled: command.enabled,
            revision: command.expectedRevision + 1,
          })
          .onConflict((conflict) =>
            conflict.columns(["ownerUserId", "targetKey"]).doUpdateSet({
              enabled: command.enabled,
              revision: sql<number>`plugin_owner_settings.revision + 1`,
            }),
          )
          .returning(["enabled", "revision"])
          .executeTakeFirstOrThrow();
        const saved = { type: command.type, ...row };
        if (!administration)
          await tx
            .insertInto("commands")
            .values({
              id: createId("command"),
              actorPrincipalId: await principalIdForUser(tx, owner),
              authoritySource: jsonValue({ kind: "user-session", userId: owner }),
              requestedBy: owner,
              idempotencyKey: command.idempotencyKey,
              type: command.type,
              payload: jsonValue({ request: command, saved }),
              status: "succeeded",
              environmentId: null,
              threadId: null,
              runId: null,
              dispatcherId: null,
              lastError: null,
            })
            .execute();
        return saved;
      });
    });
  }
}

function skillViews(
  inventory: AgentHomeSkillInventory | null,
  settings: readonly {
    readonly targetKey: string;
    readonly enabled: boolean;
    readonly revision: number;
  }[],
): SkillView[] {
  return (inventory?.skills ?? []).map(({ fullName: name, description }) => {
    const setting = settings.find((row) => row.targetKey === skillKey(name));
    return {
      name,
      description: description.slice(0, 320) || null,
      enabled: setting?.enabled ?? true,
      revision: setting?.revision ?? 0,
    };
  });
}
