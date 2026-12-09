import { describe, expect, it } from "vitest";
import {
  HostTransferCompleteRequestSchema,
  HostTransferCompleteResponseSchema,
  hostTransferCompletePath,
  mainComputerTransferProofSigningBytes,
  type MainComputerTransferProofDocument,
} from "./main-computer-completion.js";
import {
  HostTransferArchiveRequestSchema,
  TransferDownloadTokenSchema,
  transferArchiveDownloadPath,
} from "./main-computer.js";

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
      }).success,
    ).toBe(false);
  });

  it("says where the source serves its archive and what a source hands over for it", () => {
    expect(transferArchiveDownloadPath("dtr_1/a")).toBe(
      "/maintenance/v1/transfers/dtr_1%2Fa/archive",
    );
    const downloadToken = `otd_${"d".repeat(43)}`;
    expect(TransferDownloadTokenSchema.safeParse(downloadToken).success).toBe(true);
    expect(TransferDownloadTokenSchema.safeParse(`otc_${"d".repeat(43)}`).success).toBe(false);
    const archive = {
      dataKey: `${"k".repeat(43)}=`,
      downloadToken,
      sizeBytes: 4_096,
      manifest: {
        archiveId: "archive-1",
        createdAt: "2026-01-01T00:00:00.000Z",
        quiesced: true,
        sourceEpoch: 1,
        hostVersion: "1.0.0",
        postgresMajor: 17,
        latestMigration: "0001_baseline",
      },
    };
    expect(HostTransferArchiveRequestSchema.parse(archive)).toEqual(archive);
    // An older Host's attach names a stored backup, which nothing takes any more.
    expect(HostTransferArchiveRequestSchema.safeParse({ backupId: "dbk_1" }).success).toBe(false);
  });
});
