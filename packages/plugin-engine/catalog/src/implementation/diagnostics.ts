/** Catalog traces retain stable failure codes, never source documents, URLs, or authored names. */
import { Effect, Schema } from "effect";
import { CatalogImportFailed, type CatalogRecovery } from "../contracts/catalog.ts";

/** Keep the failure's safe reason on the span before product error translation. */
export const importSpan = <A, E, R>(program: Effect.Effect<A, E, R>) =>
  program.pipe(
    Effect.tapError((error) =>
      Schema.is(CatalogImportFailed)(error)
        ? Effect.annotateCurrentSpan("catalog.error.reason", error.code)
        : Effect.void,
    ),
    Effect.withSpan("catalog.custom"),
  );

/** A refusal that leaves setup to the caller's agent carries the steps that agent follows. */
export const setupRecovery =
  (recovery: CatalogRecovery) =>
  <A, E, R>(program: Effect.Effect<A, E | CatalogImportFailed, R>) =>
    program.pipe(
      Effect.mapError((error) =>
        Schema.is(CatalogImportFailed)(error) && error.code === "agent_setup_required"
          ? new CatalogImportFailed({
              code: error.code,
              reason: error.reason,
              ...(error.detection === undefined ? {} : { detection: error.detection }),
              recovery,
            })
          : error,
      ),
    );
