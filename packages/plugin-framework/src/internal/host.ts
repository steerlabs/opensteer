import { Context, Effect, Option } from "effect";
import { HttpServerRequest } from "effect/http";
import { CALL_HEADER, type HostCapabilities } from "../contract.ts";

/**
 * The loaded app's link to its host. A `Context.Reference`, so author code
 * that reads it (the app's address, accounts) carries no extra requirement.
 * Outside Opensteer (a plain test), `capabilities` is undefined.
 */
export interface HostContext {
  readonly capabilities: HostCapabilities | undefined;
  readonly appId: string;
  readonly appUrl: string;
}

/** The host's id for the call the app is running in when the host itself made it (a hook, a check). */
export const HostInvocation = Context.Reference<string | null>("apps/internal/HostInvocation", {
  defaultValue: () => null,
});

/** The invocation named by the call header of the request being served, if any. */
const requestInvocation = Effect.map(
  Effect.serviceOption(HttpServerRequest.HttpServerRequest),
  Option.match({
    onNone: () => null,
    onSome: (request) => {
      const header = request.headers[CALL_HEADER];
      if (header === undefined) return null;
      try {
        const parsed = JSON.parse(header) as { readonly invocation?: unknown };
        return typeof parsed.invocation === "string" ? parsed.invocation : null;
      } catch {
        return null;
      }
    },
  }),
);

/**
 * The host's id for the call the app is running in: the one the host made itself, or the one
 * the request being served names. Null outside a host's call, such as in a plain test.
 */
export const currentInvocation: Effect.Effect<string | null> = Effect.flatMap(
  Effect.service(HostInvocation),
  (hosted) => (hosted === null ? requestInvocation : Effect.succeed(hosted)),
);

export const Host = Context.Reference<HostContext>("apps/internal/Host", {
  defaultValue: () => ({ capabilities: undefined, appId: "local", appUrl: "http://localhost" }),
});
