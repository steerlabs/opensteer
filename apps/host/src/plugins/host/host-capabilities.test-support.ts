import type { Callback, CredentialGrant } from "@opensteer/plugin-host/protocol";
import type { HostCapabilityHandlers, HostInvocation } from "./host-capabilities.js";

export interface RecordedCapabilityCall {
  readonly path: Callback;
  readonly invocation: HostInvocation;
  readonly input: unknown;
}

/**
 * Capability handlers over an in-memory account table, recording every call they answer. Each
 * answers from the invocation it is handed: the accounts it links, never what the plugin named.
 */
export function memoryCapabilities() {
  const calls: RecordedCapabilityCall[] = [];
  const grants = new Map<string, CredentialGrant>();
  const record = (path: Callback, invocation: HostInvocation, input: unknown) =>
    calls.push({ path, invocation, input });
  const linked = (invocation: HostInvocation) =>
    invocation.links.flatMap((id) => {
      const grant = grants.get(id);
      return grant ? [grant] : [];
    });
  // Tests replace single handlers to make one misbehave.
  const handlers: { -readonly [P in keyof HostCapabilityHandlers]: HostCapabilityHandlers[P] } = {
    "/capabilities/accounts/token": async ({ invocation, input }) => {
      record("/capabilities/accounts/token", invocation, input);
      const grant = input.account.accountId
        ? grants.get(input.account.accountId)
        : linked(invocation)[0];
      return grant
        ? { ok: true, value: grant }
        : { ok: false, error: { reason: "NotLinked", message: "No linked account" } };
    },
    "/capabilities/accounts/list": async ({ invocation, input }) => {
      record("/capabilities/accounts/list", invocation, input);
      // Answers every account it holds: the server keeps those outside the invocation's links out.
      const accounts = [...grants.values()].map(({ accountId, label }) => ({ accountId, label }));
      return { ok: true, value: { accounts, url: null } };
    },
    "/capabilities/accounts/owners": async ({ invocation, input }) => {
      record("/capabilities/accounts/owners", invocation, input);
      return {
        ok: true,
        value: invocation.caller
          ? linked(invocation).map(({ accountId, label }) => ({
              owner: { kind: "user" as const, userId: invocation.caller! },
              label,
              accountId,
            }))
          : [],
      };
    },
    "/capabilities/accounts/rejected": async ({ invocation, input }) => {
      record("/capabilities/accounts/rejected", invocation, input);
      return { ok: true, value: { renewed: false } };
    },
    "/capabilities/settings/read": async ({ invocation, input }) => {
      record("/capabilities/settings/read", invocation, input);
      return { ok: true, value: { values: {}, version: "1", url: null } };
    },
    "/capabilities/pages/changed": async ({ invocation, input }) => {
      record("/capabilities/pages/changed", invocation, input);
      return { ok: true };
    },
    "/capabilities/telemetry/export": async ({ invocation, input }) => {
      record("/capabilities/telemetry/export", invocation, input);
      return { ok: true };
    },
    "/report": async ({ invocation, input }) => {
      record("/report", invocation, input);
      return { ok: true };
    },
    "/work-queued": async ({ invocation, input }) => {
      record("/work-queued", invocation, input);
      return { ok: true };
    },
  };
  return { handlers, calls, grants };
}
