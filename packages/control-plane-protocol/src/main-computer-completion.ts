import { HostInstanceIdSchema } from "@opensteer/core";
import { HostDiscoveryEnvelopeSchema } from "@opensteer/deployment-authority";
import { PersonalHostAccountAuthoritySchema } from "@opensteer/deployment-authority/personal-access-route";
import { z } from "zod";
import { MainComputerKindSchema, hostTransfersPath } from "./main-computer.js";

/**
 * Completing a move on the target computer.
 *
 * After adopting an archive (`deployment-transfer adopt`), the target Host starts with a new Host
 * instance id, new Ed25519 keys, and no Account credential. Before it may start any work, it posts
 * the one-time completion token (handed to the adopt step) and its signed Host discovery envelope
 * here. The Account flips the Deployment's epoch to this Host and answers with its new active
 * credential and first lease. Retrying this request is safe; a definitive refusal (cancelled
 * transfer or moved epoch) means this Home must never start work.
 */
export const hostTransferCompletePath = (transferId: string) =>
  `${hostTransfersPath}/${encodeURIComponent(transferId)}/complete`;

/**
 * The signed Host discovery envelope this new main computer presents to prove its new Host
 * instance identity and Ed25519 key, the same envelope a Personal Host presents when first linked.
 */
export const HostTransferCompletionProofSchema = HostDiscoveryEnvelopeSchema.refine(
  (envelope) => PersonalHostAccountAuthoritySchema.safeParse(envelope.document).success,
  { message: "Transfer completion requires a Personal Host discovery envelope" },
);
export type HostTransferCompletionProof = z.infer<typeof HostTransferCompletionProofSchema>;

export const HostTransferCompleteRequestSchema = z.strictObject({
  completionToken: z.string().min(1).max(4096),
  hostInstanceId: HostInstanceIdSchema,
  /** The adopted epoch (= source epoch + 1). */
  epoch: z.number().int().min(2),
  proof: HostTransferCompletionProofSchema,
  mainComputer: z.strictObject({
    kind: MainComputerKindSchema,
    name: z.string().trim().min(1).max(120),
  }),
});
export type HostTransferCompleteRequest = z.infer<typeof HostTransferCompleteRequestSchema>;

export const HostTransferCompleteResponseSchema = z.strictObject({
  /** The new active Host credential for this Deployment (`personal_remote_account_link`). */
  deploymentCredential: z.string().min(1).max(4096),
  epoch: z.number().int().min(2),
  /** Counted by the Host from the moment it sent the request, never from when the answer came. */
  leaseSeconds: z.number().int().min(1),
});
export type HostTransferCompleteResponse = z.infer<typeof HostTransferCompleteResponseSchema>;
