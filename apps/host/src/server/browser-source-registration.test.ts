import { generateKeyPairSync, sign } from "node:crypto";
import * as frozen from "@opensteer/browser-source-wire/frozen";
import { DeploymentIdSchema, HostInstanceIdSchema, UserIdSchema } from "@opensteer/core";
import { hostApi, type HostApiServerContext } from "@opensteer/protocol";
import { describe, expect, it, vi } from "vitest";
import type { BrowserSourceService } from "../browser/browser-source-service.js";
import { signHostDiscovery, signPersonalHostAccessRoute } from "../identity/host-keys.js";
import { handleBrowserSourceCommand } from "./browser-source-registration.js";

/**
 * Shipped wire-4 extensions read these with `@opensteer/browser-source-wire/frozen`.
 * The shapes and signing bytes alone are proven in deployment-authority; this
 * proves what this Host actually signs and puts in an invitation.
 */
describe("what the Host signs for a Chrome connection", () => {
  it.each([
    ["a Mac, its loopback address first", "http://127.0.0.1:4310", false],
    ["a Cloud Computer, its Opensteer's stable address first", "https://computer-1.test", true],
  ])(
    "parses and verifies under the frozen copies a wire-4 extension uses: %s",
    async (_name, canonicalOrigin, routeFirst) => {
      const keys = generateKeyPairSync("ed25519");
      const authorityDocument = {
        canonicalOrigin,
        deploymentId: DeploymentIdSchema.parse("dep_66666666-6666-4666-8666-666666666666"),
        hostInstanceId: HostInstanceIdSchema.parse("hst_77777777-7777-4777-8777-777777777777"),
        hostKey: { algorithm: "Ed25519" as const },
        deploymentShape: { kind: "personal" as const },
      };
      const authority = signHostDiscovery(keys, authorityDocument);
      const route = signPersonalHostAccessRoute(keys, {
        authority: authorityDocument,
        documentVersion: 2,
        purpose: "opensteer-personal-access-route",
        route: { generation: 3, kind: "connect", origin: "https://connect-frozen.opensteer.test" },
      });
      const sessionId = "ses_88888888-8888-4888-8888-888888888888";
      const createPairing = vi.fn(async () => ({
        code: "c".repeat(43),
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        pairingId: "pair-1",
      }));
      const output = await handleBrowserSourceCommand(
        {
          authority,
          canonicalOrigin,
          currentRoute: async () => route,
          deploymentName: async () => "Tim's Mac",
          passwords: {} as never,
          personal: true,
          revalidateSession: async () => {},
          service: { createPairing } as Pick<
            BrowserSourceService,
            "createPairing"
          > as BrowserSourceService,
          signInvitation: (bytes) => sign(null, bytes, keys.privateKey).toString("base64url"),
        },
        { idempotencyKey: "pair", type: "browser.source.pair" },
        {
          session: {
            id: sessionId,
            user: { id: UserIdSchema.parse("usr_55555555-5555-4555-8555-555555555555") },
          },
          surface: "canonical",
        } as unknown as HostApiServerContext,
      );
      if (output.type !== "browser.source.pair") throw new Error("Expected a pairing");

      // The connection's device is derived from the verified sign-in and the surface it reached,
      // never from a field the caller chose: the command has no device to name. Only a Mac's own
      // loopback address is "this Mac".
      expect(createPairing).toHaveBeenCalledWith(
        expect.objectContaining({ caller: { sessionId, onThisMac: !routeFirst } }),
      );
      expect(
        hostApi["commands.dispatch"].payload.safeParse({
          deviceId: "dev_88888888-8888-4888-8888-888888888888",
          idempotencyKey: "pair",
          type: "browser.source.pair",
        }).success,
      ).toBe(false);
      expect(frozen.verifyHostDiscoveryEnvelope(authority)).toEqual(authority.document);
      expect(frozen.verifyPersonalHostAccessRouteEnvelope(route)).toEqual(route);
      expect(frozen.decodeBrowserSourceInvitation(output.pairing.invitation)).toMatchObject({
        authority,
        destinations: routeFirst
          ? [
              { origin: route.document.route.origin, route },
              { origin: canonicalOrigin, route: null },
            ]
          : [
              { origin: canonicalOrigin, route: null },
              { origin: route.document.route.origin, route },
            ],
        version: 2,
      });
    },
  );
});
