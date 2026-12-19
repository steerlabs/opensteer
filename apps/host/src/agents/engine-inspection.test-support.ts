import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { HttpHostClient, type WebSocketClient } from "@opensteer/client/host";
import { HarnessRegistry } from "@opensteer/harness";
import {
  CursorHarnessDriver,
  CursorSdkCatalogError,
  type CursorSdkCatalogClient,
} from "@opensteer/harness-cursor";
import WebSocket from "ws";
import { startVerticalStack, type VerticalStack } from "./vertical-stack.test-support.js";

export function createScenarioCursorCatalogClient(
  statePath: string,
  onCall?: (scenario: string) => void,
): CursorSdkCatalogClient {
  return {
    async readCatalog() {
      const scenario = (await readFile(statePath, "utf8")).trim();
      onCall?.(scenario);
      if (
        scenario === "logged-out" ||
        scenario === "status-auth-required" ||
        scenario === "models-auth-required"
      ) {
        throw new CursorSdkCatalogError({
          authenticationFailure: true,
          message: "Cursor SDK authentication failed.",
          status: 401,
        });
      }
      if (scenario === "no-models") {
        return { models: [] };
      }
      return {
        models: [
          {
            displayName: "Composer 2.5",
            id: "composer-2.5",
            variants: [{ displayName: "Default", isDefault: true, params: [] }],
          },
          {
            displayName: "Claude Opus 4.6",
            id: "claude-4.6-opus",
            parameters: [
              {
                displayName: "Reasoning",
                id: "effort",
                values: [
                  { displayName: "Medium", value: "medium" },
                  { displayName: "High", value: "high" },
                ],
              },
            ],
            variants: [
              {
                displayName: "Medium",
                isDefault: true,
                params: [{ id: "effort", value: "medium" }],
              },
              { displayName: "High", params: [{ id: "effort", value: "high" }] },
            ],
          },
        ],
        user: {
          apiKeyName: "Opensteer",
          createdAt: "2026-01-01T00:00:00.000Z",
          userEmail: "cursor@example.test",
        },
      };
    },
  };
}

/** A repository-owned Cursor SDK stub, isolated from every installed engine and account. */
export async function startEngineInspectionStack(
  databaseUrl: string,
  scratch: string,
  options?: { readonly externalSignInOnly?: boolean },
) {
  const state = join(scratch, "scenario");
  await writeFile(state, "happy");
  const stack = await startVerticalStack({
    databaseUrl,
    harnesses: () => {
      const registry = new HarnessRegistry();
      const driver = new CursorHarnessDriver({
        catalogClient: createScenarioCursorCatalogClient(state),
        nodeExecutable: process.execPath,
        resolveApiKey: async () => "key_test_inspection",
      });
      if (options?.externalSignInOnly) {
        const inspect = driver.inspect.bind(driver);
        driver.inspect = async (input) => {
          const catalog = await inspect(input);
          return { ...catalog, setupMethods: [] };
        };
      }
      registry.registerDriver(driver);
      return registry;
    },
    harnessInstance: { config: {}, driverKind: "cursor", sourceId: "cursor", stateKind: "ambient" },
    catalogTimeoutMs: 10_000,
    runTimeoutMs: 10_000,
  });
  return { stack, state };
}

export function engineInspectionViewer(stack: VerticalStack): HttpHostClient {
  return new HttpHostClient({
    baseUrl: stack.hostOrigin,
    fetch: (input, init) => {
      const headers = new Headers(init?.headers);
      headers.set("cookie", stack.sessionCookie);
      headers.set("origin", stack.hostOrigin.origin);
      return fetch(input, { ...init, headers });
    },
    webSocketFactory: (url) =>
      new WebSocket(url, {
        headers: { cookie: stack.sessionCookie, origin: stack.hostOrigin.origin },
      }) as unknown as WebSocketClient,
  });
}
