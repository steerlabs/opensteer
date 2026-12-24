import { createId, type AgentGrant } from "@opensteer/core";
import { expect, it, vi } from "vitest";
import type { AccessAsk } from "../access/access-ask.js";
import type { ConnectionCaller } from "../mcp/agent-caller.js";
import { pluginAccessTarget } from "./plugin-permission.js";

const pluginId = "app_mail";
const whole = { kind: "plugin", pluginId, source: { kind: "plugin" } };
const account = (accountId: string) => ({ ...whole, source: { kind: "account", accountId } });

function agent(accounts?: readonly string[]): ConnectionCaller {
  const connectionId = createId("agentConnection");
  const grant: AgentGrant = {
    scope: "selected",
    tasks: false,
    resources: [
      {
        kind: "plugin",
        target: { kind: "installed", pluginId },
        access: "read-write",
        ...(accounts
          ? { accounts: accounts.map((accountId) => ({ accountId, access: "read-write" })) }
          : {}),
      },
    ],
  };
  return {
    kind: "connection",
    connectionId,
    key: `connection:${connectionId}`,
    userId: createId("user"),
    accessMode: "full-access",
    grantRevision: 1,
    grant,
  };
}

const access = {
  decision: vi.fn(async () => ({ answer: "allow" })),
} as unknown as AccessAsk;
const target = (caller: ConnectionCaller, input: unknown, linked?: readonly string[]) =>
  pluginAccessTarget(access, caller, pluginId, undefined, input, linked);

it("tells accounts apart by the agent's own list where the person chose nothing for one", async () => {
  const limited = agent(["acc_work", "acc_home"]);
  // The account it names is the one it was given, never the whole plugin it was not.
  await expect(target(limited, { accountId: "acc_work" })).resolves.toEqual(account("acc_work"));
  // A program, or a call that names none: one of its accounts serves it, so nothing is asked.
  await expect(target(limited, null)).resolves.toBeNull();
  await expect(target(limited, { accountId: "acc_other" })).rejects.toMatchObject({
    code: "not_found",
  });
});

it("asks about the whole plugin where neither tells accounts apart", async () => {
  await expect(target(agent(), { accountId: "acc_work" })).resolves.toEqual(whole);
  await expect(target(agent(["acc_work"]), null, [])).resolves.toEqual(whole);
});

it("asks about nothing for a call that names an account the plugin doesn't have", async () => {
  const asking = { decision: async () => ({ answer: "ask" }) } as unknown as AccessAsk;
  const ask = (input: unknown, linked?: readonly string[]) =>
    pluginAccessTarget(asking, agent(), pluginId, undefined, input, linked);
  await expect(ask({}, ["acc_work"])).resolves.toEqual(account("acc_work"));
  await expect(ask({}, [])).resolves.toEqual(whole);
  for (const accountId of ["acc_other", "wrong-id", "", 7, null])
    for (const linked of [["acc_work"], [], undefined])
      await expect(ask({ accountId }, linked)).rejects.toMatchObject({ code: "not_found" });
});
