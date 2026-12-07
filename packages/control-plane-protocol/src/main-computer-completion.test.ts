import { generateKeyPairSync, sign } from "node:crypto";
import { DeploymentIdSchema, HostInstanceIdSchema } from "@opensteer/core";
import {
  HostDiscoveryDocumentSchema,
  hostDiscoverySigningBytes,
} from "@opensteer/deployment-authority";
import { describe, expect, it } from "vitest";
import {
  HostTransferCompleteRequestSchema,
  HostTransferCompleteResponseSchema,
  hostTransferCompletePath,
} from "./main-computer-completion.js";

function signedProof(canonicalOrigin: string) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const document = HostDiscoveryDocumentSchema.parse({
    canonicalOrigin,
    deploymentId: DeploymentIdSchema.parse("dep_01234567-89ab-4cde-8f01-23456789abcd"),
    hostInstanceId: HostInstanceIdSchema.parse("hst_01234567-89ab-4cde-8f01-23456789abcd"),
    hostKey: { algorithm: "Ed25519" },
    deploymentShape: { kind: "personal" },
  });
  return {
    document,
    publicKey: {
      algorithm: "Ed25519" as const,
      spki: publicKey.export({ format: "der", type: "spki" }).toString("base64url"),
    },
    signature: sign(null, hostDiscoverySigningBytes(document), privateKey).toString("base64url"),
  };
}

describe("main-computer transfer completion protocol", () => {
  it("builds the transfer completion path and validates loopback and cloud-computer requests", () => {
    expect(hostTransferCompletePath("trf_1/a")).toBe("/v1/host/transfers/trf_1%2Fa/complete");

    for (const [origin, kind] of [
      ["http://127.0.0.1:4310", "mac"],
      ["https://home.opensteer.example", "cloud-computer"],
    ] as const) {
      const parsed = HostTransferCompleteRequestSchema.parse({
        completionToken: "tok_secret_completion",
        hostInstanceId: "hst_01234567-89ab-4cde-8f01-23456789abcd",
        epoch: 2,
        proof: signedProof(origin),
        mainComputer: { kind, name: "Studio Mac" },
      });
      expect(parsed.epoch).toBe(2);
      expect(parsed.mainComputer.kind).toBe(kind);
    }

    expect(
      HostTransferCompleteRequestSchema.safeParse({
        completionToken: "tok_secret_completion",
        hostInstanceId: "hst_01234567-89ab-4cde-8f01-23456789abcd",
        epoch: 1,
        proof: signedProof("http://127.0.0.1:4310"),
        mainComputer: { kind: "mac", name: "Studio Mac" },
      }).success,
    ).toBe(false);

    expect(
      HostTransferCompleteResponseSchema.parse({
        deploymentCredential: "cred_new_host",
        epoch: 2,
        leaseSeconds: 3600,
      }),
    ).toEqual({
      deploymentCredential: "cred_new_host",
      epoch: 2,
      leaseSeconds: 3600,
    });
  });
});
