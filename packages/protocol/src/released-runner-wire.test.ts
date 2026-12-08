import { describe, expect, it } from "vitest";
import { IntegrationServerIdSchema } from "@opensteer/integration-core";
import { AppRuntimeSpecSchema } from "./apps.js";
import {
  HostIntegrationsMcpOpenSchema,
  IntegrationsModuleEventSchema,
  RunnerIntegrationsMcpClosedSchema,
} from "./computer-apps.js";

/**
 * Runners are not held to the Host API window: a Runner dials `/internal/v1/runners`, which the
 * personal version gate does not cover, and a second Mac or an Agent Phone keeps its release until
 * its own update. Stable 0.1.808 is what those computers run while a Home moves to Beta, so every
 * frame either side sends must still parse on the other.
 *
 * A frame that fails `IntegrationsModuleEventSchema` closes the whole integrations stream
 * (`apps/host/src/server.ts`, the auxiliary loop's catch → `closeProtocolSocket`), and a frame a
 * 0.1.808 Runner cannot parse closes its Runner connection and aborts its work
 * (0.1.808 `apps/runner/src/host/host-connection.ts` `parseHostFrame`).
 */
describe("a 0.1.808 Runner and Agent Phone with a Home of this tree", () => {
  it("reads an MCP session's close as a 0.1.808 Runner or Agent Phone sends it", () => {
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

  it("sends an MCP session's close in a shape a 0.1.808 Home reads", () => {
    // The reverse: a second Mac or Agent Phone on Beta attached to a Home still on Stable.
    // 0.1.808's `RunnerIntegrationsMcpClosedSchema` is this strict object without `confirmed`
    // (`git show desktop-v0.1.808:packages/protocol/src/computer-apps.ts`), and its Home closes the
    // integrations stream on a frame it cannot parse, as this tree's does.
    const releasedHomeReads = RunnerIntegrationsMcpClosedSchema.omit({ confirmed: true });
    const sentByThisTree = RunnerIntegrationsMcpClosedSchema.parse({
      bootId: "rbt_22222222-2222-4222-8222-222222222222",
      connectionGeneration: 7,
      connectionId: "rcn_99999999-9999-4999-8999-999999999999",
      connectionLeaseId: "rls_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      runnerId: "rnr_33333333-3333-4333-8333-333333333333",
      auxiliaryStreamId: "rax_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      module: "integrations",
      confirmed: true,
      error: { code: "unapproved", message: "An Android phone runs no MCP servers." },
      sessionId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
      type: "runner.integrations.mcp.closed",
    });
    expect(releasedHomeReads.safeParse(sentByThisTree).error?.issues ?? []).toEqual([]);
  });

  it("opens an MCP server on a 0.1.808 Runner only with an ID that Runner reads", () => {
    // 0.1.808's `HostIntegrationsMcpOpenSchema.serverId` is `IntegrationServerIdSchema` alone
    // (`git show desktop-v0.1.808:packages/protocol/src/computer-apps.ts`). This tree's Home sends
    // `attempt.transportResourceId ?? server.pluginId` (`apps/host/src/plugins/parts/server-mcp.ts`),
    // so a stdio or attach server published on this tree, which has no legacy transport ID, is
    // opened with its plugin ID, an `app_` ID.
    const pluginId = "app_0b1c2d3e-4f50-4617-8899-aabbccddeeff";
    expect(HostIntegrationsMcpOpenSchema.shape.serverId.safeParse(pluginId).success).toBe(true);
    expect(IntegrationServerIdSchema.safeParse(pluginId).success).toBe(true);
  });

  it("starts a plugin server on a 0.1.808 Runner only with a spec that Runner reads", () => {
    // 0.1.808's `AppRuntimeSpecSchema` is this strict object without the four fields this tree
    // added (`git show desktop-v0.1.808:packages/protocol/src/apps.ts`). This tree's Home sends
    // `targetRunnerId` and `snapshotDigest` for a server placed on a computer other than Agent
    // home's (`apps/host/src/plugins/parts/server-part.ts` `#spec`), gated by no Runner capability.
    const released = AppRuntimeSpecSchema.omit({
      targetRunnerId: true,
      snapshotDigest: true,
      packageSource: true,
      prepare: true,
    });
    const agentHome = {
      computerId: "rnr_11111111-1111-4111-8111-111111111111",
      path: "/Users/person/Opensteer",
    };
    const secondMac = "rnr_22222222-2222-4222-8222-222222222222";
    const spec = AppRuntimeSpecSchema.parse({
      appId: "app_0b1c2d3e-4f50-4617-8899-aabbccddeeff",
      version: 1,
      generation: 1,
      port: 50_000,
      folder: { ...agentHome, path: "/Users/person/Opensteer/plugins/notes" },
      command: "node server.js",
      agentHome,
      targetRunnerId: secondMac,
      snapshotDigest: "a".repeat(64),
    });
    expect(released.safeParse(spec).error?.issues ?? []).toEqual([]);
  });
});
