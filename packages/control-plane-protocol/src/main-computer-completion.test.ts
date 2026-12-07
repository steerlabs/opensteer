import { describe, expect, it } from "vitest";
import {
  HostTransferCompleteRequestSchema,
  HostTransferCompleteResponseSchema,
  hostTransferCompletePath,
  mainComputerTransferProofSigningBytes,
  type MainComputerTransferProofDocument,
} from "./main-computer-completion.js";

const document: MainComputerTransferProofDocument = {
  purpose: "opensteer-main-computer-transfer",
  transferId: "trf_1",
  deploymentId: "dep_01234567-89ab-4cde-8f01-23456789abcd" as never,
  fromEpoch: 1,
  hostInstanceId: "hst_01234567-89ab-4cde-8f01-23456789abcd" as never,
  completionTokenSha256: "h".repeat(43),
  issuedAt: "2026-01-01T00:00:00.000Z",
  expiresAt: "2026-01-01T00:04:00.000Z",
};
const request = {
  completionToken: `otc_${"t".repeat(43)}`,
  authorityEnvelope: { document: {}, signature: "s" },
  proof: { document, signature: "s".repeat(86) },
  mainComputer: { kind: "mac", name: "Studio Mac" },
};

describe("main-computer transfer completion protocol", () => {
  it("builds the completion path and signs every field of the proof in one fixed order", () => {
    expect(hostTransferCompletePath("trf_1/a")).toBe("/v1/host/transfers/trf_1%2Fa/complete");
    expect(new TextDecoder().decode(mainComputerTransferProofSigningBytes(document))).toBe(
      `opensteer-main-computer-transfer-v1\0${JSON.stringify([
        "opensteer-main-computer-transfer",
        "trf_1",
        document.deploymentId,
        1,
        document.hostInstanceId,
        document.completionTokenSha256,
        document.issuedAt,
        document.expiresAt,
      ])}`,
    );
  });

  it("accepts a completion for a Mac or a Cloud Computer and refuses loose shapes", () => {
    for (const kind of ["mac", "cloud-computer"] as const)
      expect(
        HostTransferCompleteRequestSchema.parse({
          ...request,
          mainComputer: { kind, name: "Studio Mac" },
        }).mainComputer.kind,
      ).toBe(kind);
    expect(
      HostTransferCompleteRequestSchema.safeParse({ ...request, completionToken: "tok_secret" })
        .success,
    ).toBe(false);
    expect(HostTransferCompleteRequestSchema.safeParse({ ...request, epoch: 2 }).success).toBe(
      false,
    );
    expect(
      HostTransferCompleteResponseSchema.safeParse({
        deploymentCredential: `osc_${"c".repeat(43)}`,
        epoch: 1,
        leaseSeconds: 3600,
      }).success,
    ).toBe(false);
  });
});
