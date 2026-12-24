import { createPrivateKey, createPublicKey } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tokenDigest } from "../packages/core/src/crypto.js";

import {
  iphoneIntegrationsProtocolVersion,
  runnerDescriptorProfileRefusal,
  runnerDeviceFactsCapability,
  RunnerChallengeSchema,
  RunnerDescriptorSchema,
  RunnerAuxiliaryChallengeSchema,
  RunnerBootIdSchema,
  RunnerWireProofSchema,
  RunnerIntegrationsMcpClosedSchema,
  RunnerIntegrationsMcpMessageSchema,
  RunnerIntegrationsMcpOpenedSchema,
  RunnerDeviceFactsSchema,
  RunnerOperationalMessageSchema,
  RunnerAuxiliaryAuthenticateSchema,
} from "../packages/protocol/src/index.js";
import { RunnerIdSchema } from "../packages/core/src/ids.js";
import {
  canonicalRunnerPublicKeyPem,
  createRunnerAuthenticationSignature,
  createRunnerEnrollmentSignature,
  runnerPublicKeyFingerprint,
  verifyRunnerAuthenticationSignature,
  verifyRunnerEnrollmentSignature,
  createRunnerAuxiliarySignature,
  verifyDeviceLeaveSignature,
  verifyDeviceSessionBindingSignature,
  verifyRunnerAuxiliarySignature,
} from "../packages/runner-auth/src/index.js";
import { describe, expect, it } from "vitest";

// Build the production Swift vector before this native VM/CI test. Compiler
// startup is not part of the wire assertion's runtime budget.
const vectorExecutable = fileURLToPath(
  new URL("../apps/mobile/modules/iphone-apps/ios/.build/debug/IphoneAppsVectors", import.meta.url),
);

function key(seed: Uint8Array) {
  const prefix = Buffer.from("302e020100300506032b657004220420", "hex");
  return createPrivateKey({ format: "der", type: "pkcs8", key: Buffer.concat([prefix, seed]) });
}

const runnerSeed = Uint8Array.from({ length: 32 }, (_, index) => index);
const runner = key(runnerSeed);
const runnerPublic = createPublicKey(runner);
const now = Date.parse("2030-01-01T12:00:00.000Z");
const challenge = RunnerChallengeSchema.parse({
  type: "host.challenge" as const,
  challengeId: "rch_11111111-1111-4111-8111-111111111111",
  expiresAt: "2030-01-01T12:00:15.000Z",
  hostSessionId: "A".repeat(32),
  nonce: "B".repeat(43),
  proofFormatVersion: 2,
});
const auxiliaryChallenge = RunnerAuxiliaryChallengeSchema.parse({
  type: "host.auxiliary.challenge" as const,
  challengeId: "rch_22222222-2222-4222-8222-222222222222",
  expiresAt: "2030-01-01T12:00:15.000Z",
  hostSessionId: "C".repeat(32),
  nonce: "D".repeat(43),
  module: "integrations" as const,
});
const descriptor = {
  bootId: "rbt_33333333-3333-4333-8333-333333333333",
  capabilities: ["builtin-plugins-v1", runnerDeviceFactsCapability],
  device: { form: "phone", platform: "ios" },
  modules: {
    integrations: { platform: "ios", protocolVersion: iphoneIntegrationsProtocolVersion },
  },
  name: "iPhone — Calendar ✓",
  runnerId: "rnr_44444444-4444-4444-8444-444444444444",
  runnerKind: "local",
  runtimeVersion: "0.1.202",
};
const device = {
  deploymentId: "dep_55555555-5555-4555-8555-555555555555",
  sessionId: "ses_66666666-6666-4666-8666-666666666666",
  issuedAt: "2030-01-01T12:00:00.000Z",
};
const token = "iphone-enrollment-token-0123456789abcdefghijklmnopqrstuvwxyz";
const ticket = "eyJhbGciOiJFZERTQSJ9.eyJ4IjoxfQ.c2ln";
const fence = {
  bootId: descriptor.bootId,
  connectionGeneration: 3,
  connectionId: "rcn_99999999-9999-4999-8999-999999999999",
  connectionLeaseId: "rls_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  runnerId: descriptor.runnerId,
  auxiliaryStreamId: "rax_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  module: "integrations" as const,
};

describe.runIf(process.env.OPENSTEER_IPHONE_APPS_NATIVE_TESTS === "1")(
  "production Swift iPhone wire against TypeScript Host",
  () => {
    it("signs and verifies both directions, and parses the emitted wire frames", () => {
      const proof = { challenge, descriptor };
      const credential = { kind: "host-enrollment-token" as const, enrollmentToken: token };
      const publicKeyPem = canonicalRunnerPublicKeyPem(runnerPublic);
      const aux = {
        bootId: RunnerBootIdSchema.parse(descriptor.bootId),
        challenge: auxiliaryChallenge,
        module: "integrations" as const,
        runnerId: RunnerIdSchema.parse(descriptor.runnerId),
        ticket,
      };
      const expected = {
        publicKeyPem,
        keyId: runnerPublicKeyFingerprint(publicKeyPem),
        authentication: createRunnerAuthenticationSignature(runner, proof),
        enrollment: createRunnerEnrollmentSignature(runner, { ...proof, credential, publicKeyPem }),
        auxiliary: createRunnerAuxiliarySignature(runner, aux),
      };
      const input = {
        runnerSeed: Buffer.from(runnerSeed).toString("hex"),
        descriptor,
        challenge,
        auxiliaryChallenge,
        token,
        ticket,
        fence,
        sentAt: "2030-01-01T12:00:00.000Z",
        device,
        expected,
      };
      if (!existsSync(vectorExecutable)) {
        throw new Error(
          `IphoneAppsVectors binary not found at ${vectorExecutable}. Build it first with: ` +
            "swift build --package-path apps/mobile/modules/iphone-apps/ios --product IphoneAppsVectors",
        );
      }
      const output = JSON.parse(
        execFileSync(vectorExecutable, [], {
          input: JSON.stringify(input),
          maxBuffer: 2_000_000,
        }).toString(),
      ) as {
        actual: typeof expected;
        descriptor: Record<string, unknown>;
        devices: { bind: string; leave: string };
        matches: Record<keyof typeof expected, boolean>;
        rejectsTampering: Record<
          string,
          { wrongKey: boolean; changedData: boolean; changedSignature: boolean }
        >;
        frames: Record<string, Record<string, unknown>>;
      };
      expect(output.matches).toEqual(
        Object.fromEntries(Object.keys(expected).map((key) => [key, true])),
      );
      expect(output.rejectsTampering).toEqual(
        Object.fromEntries(
          ["authentication", "enrollment", "auxiliary"].map((key) => [
            key,
            { wrongKey: true, changedData: true, changedSignature: true },
          ]),
        ),
      );
      expect(
        verifyRunnerAuthenticationSignature(
          runnerPublic,
          { ...proof, signature: output.actual.authentication },
          now,
        ),
      ).toBe(true);
      expect(
        verifyRunnerEnrollmentSignature(
          runnerPublic,
          { ...proof, credential, publicKeyPem, signature: output.actual.enrollment },
          now,
        ),
      ).toBe(true);
      expect(
        verifyRunnerAuxiliarySignature(
          runnerPublic,
          { ...aux, signature: output.actual.auxiliary },
          now,
        ),
      ).toBe(true);
      const deviceProof = { ...device, runnerId: descriptor.runnerId };
      expect(
        verifyDeviceSessionBindingSignature(
          runnerPublic,
          { ...deviceProof, signature: output.devices.bind },
          now,
        ),
      ).toBe(true);
      expect(
        verifyDeviceLeaveSignature(runnerPublic, {
          ...deviceProof,
          signature: output.devices.leave,
        }),
      ).toBe(true);
      expect(tokenDigest(ticket)).toMatch(/^sha256:/);
      expect(RunnerWireProofSchema.parse(output.frames.enroll).type).toBe("runner.enroll");
      expect(RunnerWireProofSchema.parse(output.frames.authenticate).type).toBe(
        "runner.authenticate",
      );
      expect(RunnerAuxiliaryAuthenticateSchema.parse(output.frames.auxiliary).type).toBe(
        "runner.auxiliary.authenticate",
      );
      expect(RunnerOperationalMessageSchema.parse(output.frames.heartbeat).type).toBe(
        "runner.heartbeat",
      );
      expect(RunnerOperationalMessageSchema.parse(output.frames.modules).type).toBe(
        "runner.modules.report",
      );
      expect(RunnerDeviceFactsSchema.parse(output.frames.facts).facts.permissions).toEqual({
        photos: "requestable",
        location: "requestable",
        calendars: "write-only",
        contacts: "limited",
        reminders: "denied",
      });
      const parsedDescriptor = RunnerDescriptorSchema.parse(output.descriptor);
      expect(parsedDescriptor.capabilities).toEqual(descriptor.capabilities);
      expect(parsedDescriptor.modules.integrations).toEqual(descriptor.modules.integrations);
      expect(runnerDescriptorProfileRefusal("iphone", parsedDescriptor)).toBeNull();
      expect(RunnerIntegrationsMcpOpenedSchema.parse(output.frames.mcpOpened).type).toBe(
        "runner.integrations.mcp.opened",
      );
      expect(RunnerIntegrationsMcpMessageSchema.parse(output.frames.mcpMessage).type).toBe(
        "runner.integrations.mcp.message",
      );
      const mcpClosed = RunnerIntegrationsMcpClosedSchema.parse(output.frames.mcpClosed);
      expect(mcpClosed.confirmed).toBe(true);
      expect(mcpClosed.error).toBeNull();
      const mcpClosedError = RunnerIntegrationsMcpClosedSchema.parse(output.frames.mcpClosedError);
      expect(mcpClosedError.confirmed).toBe(true);
      expect(mcpClosedError.error?.code).toBe("unapproved");
    });
  },
);
