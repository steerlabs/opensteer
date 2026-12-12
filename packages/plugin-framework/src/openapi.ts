// oxlint-disable-next-line typescript/triple-slash-reference -- These ambient declarations must reach authors who import this entrypoint.
/// <reference path="./internal/openapi/untyped-modules.d.ts" />
/**
 * `apps/openapi`: an OpenAPI document as tools of the app's MCP server. A subpath of its own, so
 * an app that does not use it carries none of its code.
 *
 * ```ts
 * import { OpenApi } from "apps/openapi"
 * ```
 */
export * as OpenApi from "./internal/openapi/part.ts";
