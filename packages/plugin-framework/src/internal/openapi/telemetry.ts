import { Effect, type Tracer } from "effect";

export type Owner = "opensteer" | "app" | "upstream" | "person" | "lease" | "background";

export const owned =
  (owner: Owner, name: string, options?: Tracer.SpanOptionsNoTrace) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.withSpan(name, {
        ...options,
        attributes: { ...options?.attributes, "opensteer.owner": owner },
      }),
    );

export const invocationFetch = (_signal: AbortSignal) =>
  Effect.die(
    new Error(
      "An invocation's fetch belongs to the earlier app format; OpenApi.tools sends with its http option",
    ),
  ) as Effect.Effect<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>;
