import { describe, expect, it } from "vitest";
import { IntegrationServerIdSchema } from "@opensteer/integration-core";
import { AppRuntimeSpecSchema } from "./apps.js";
import { HostIntegrationsMcpOpenSchema, IntegrationsModuleEventSchema } from "./computer-apps.js";

/**
 * Kept for 0.1.808. Checks three schema-level invariants for plugin-server wire compatibility
 * against this tree's own schemas (not a recorded 0.1.808 wire baseline):
 * 1. `IntegrationsModuleEventSchema` still parses a `runner.integrations.mcp.closed` frame copied
 *    from 0.1.808 without `confirmed`.
 * 2. `HostIntegrationsMcpOpenSchema.shape.serverId` accepts a plugin ID that
 *    `IntegrationServerIdSchema` rejects.
 * 3. `AppRuntimeSpecSchema` omits-checked without the four plugin-server fields added in this tree
 *    rejects a spec carrying those fields.
 *
 * The reverse direction (a Runner of this tree sending `confirmed` only when the Home's challenge
 * advertises `mcpClosedConfirmed`) is tested in `apps/runner/src/computer-apps/module-handler.test.ts`.
 * Capability gating on `plugin-servers-v1` is tested in `apps/host/src/computer-apps/computer-app-hub.test.ts`,
 * `apps/host/src/plugins/plugin-tunnel-released-runner.test.ts`, and
 * `apps/host/src/plugins/plugin-server-released-runner.integration.test.ts`.
 */
describe("plugin-server wire schema compatibility (kept for 0.1.808)", () => {
  it("parses a 0.1.808 runner.integrations.mcp.closed frame without confirmed", () => {
    // Verbatim from 0.1.808's `apps/agent-phone/app/src/test/resources/wire-fixture.json`
    // (`mcpClosed`, what `IntegrationsWire.mcpUnapproved` sends). 0.1.808's Mac Runner sends the
    // same fields from `local-mcp-servers.ts` `#closed` and `module-handler.ts` `#refuseMcp`.
    const released = {
      bootId: "rbt_22222222-2222-4222-8222-222222222222",
      connectionGeneration: 7,
      connectionId: "rcn_99999999-9999-4999-8999-999999999999",
      connectionLeaseId: "rls_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      runnerId: "rnr_33333333-3333-4333-8333-333333333333",
      auxiliaryStreamId: "rax_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      module: "integrations",
      error: { code: "unapproved", message: "An Android phone runs no MCP servers." },
      sessionId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
      type: "runner.integrations.mcp.closed",
    };
    expect(IntegrationsModuleEventSchema.safeParse(released).error?.issues ?? []).toEqual([]);
  });

  it("accepts a plugin ID in HostIntegrationsMcpOpenSchema.serverId that IntegrationServerIdSchema rejects", () => {
    // In 0.1.808, `HostIntegrationsMcpOpenSchema.serverId` was `IntegrationServerIdSchema` alone.
    // This tree opens a placed plugin server by its plugin ID, so it must only be sent to a Runner
    // that advertises `plugin-servers-v1`.
    const pluginId = "app_0b1c2d3e-4f50-4617-8899-aabbccddeeff";
    expect(HostIntegrationsMcpOpenSchema.shape.serverId.safeParse(pluginId).success).toBe(true);
    expect(IntegrationServerIdSchema.safeParse(pluginId).success).toBe(false);
  });

  it("rejects a plugin server spec against AppRuntimeSpecSchema without the four added fields", () => {
    // Dropping the four fields this tree added (`targetRunnerId`, `snapshotDigest`,
    // `packageSource`, `prepare`) from this tree's strict `AppRuntimeSpecSchema` shows why a spec
    // carrying them must be gated on `plugin-servers-v1`.
    const withoutPluginServerFields = AppRuntimeSpecSchema.omit({
      targetRunnerId: true,
      snapshotDigest: true,
      packageSource: true,
      prepare: true,
    });
    const agentHome = {
      computerId: "rnr_11111111-1111-4111-8111-111111111111",
      path: "/Users/person/Opensteer",
    };
    const spec = AppRuntimeSpecSchema.parse({
      appId: "app_0b1c2d3e-4f50-4617-8899-aabbccddeeff",
      version: 1,
      generation: 1,
      port: 50_000,
      folder: { ...agentHome, path: "/Users/person/Opensteer/plugins/notes" },
      command: "node server.js",
      agentHome,
      targetRunnerId: "rnr_22222222-2222-4222-8222-222222222222",
      snapshotDigest: "a".repeat(64),
    });
    expect(withoutPluginServerFields.safeParse(spec).success).toBe(false);
  });
});
