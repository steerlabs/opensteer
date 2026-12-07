import { DeploymentIdSchema, HostInstanceIdSchema } from "@opensteer/core";
import { z } from "zod";

/**
 * The main computer's lease on its Opensteer.
 *
 * One Deployment runs on one computer at a time. The Account is the only place that can say which:
 * it pins (`deploymentId`, `epoch`, the active Host instance) and hands that instance a lease it
 * must keep renewing. A Host whose lease has run out starts no work until the Account confirms it
 * is still current, and a Host the Account has moved on from learns so here and never starts work
 * again. The epoch only ever rises, by one, when the Account moves the Deployment to another
 * computer.
 */
export const hostLeasePath = "/v1/host/lease";

/**
 * How long a granted lease lasts, and how often its holder renews it.
 *
 * The lifetime is the longest a main computer keeps starting work while it cannot reach the
 * Account, and also the longest a Restore onto another computer waits after the old one was last
 * heard from. The Account adds `hostLeaseClockMargin` on its side before it treats a lease as
 * over, and the Host subtracts it, so neither clock's error can make two computers current.
 */
export const hostLeaseLifetimeMilliseconds = 60 * 60 * 1_000;
export const hostLeaseRenewIntervalMilliseconds = 5 * 60 * 1_000;
export const hostLeaseClockMarginMilliseconds = 2 * 60 * 1_000;

export const MainComputerKindSchema = z.enum(["mac", "cloud-computer"]);
export type MainComputerKind = z.infer<typeof MainComputerKindSchema>;

export const HostLeaseRequestSchema = z.strictObject({
  deploymentId: DeploymentIdSchema,
  hostInstanceId: HostInstanceIdSchema,
  /** The epoch this Host believes it holds, from its own database. */
  epoch: z.number().int().min(1),
  /** The computer's own name as its owner sees it ("Tim's MacBook Pro"), for other devices. */
  mainComputer: z.strictObject({
    kind: MainComputerKindSchema,
    name: z.string().trim().min(1).max(120),
  }),
});
export type HostLeaseRequest = z.infer<typeof HostLeaseRequestSchema>;

export const HostLeaseResponseSchema = z.discriminatedUnion("status", [
  /** This instance is the main computer for `epoch` and may start work for `leaseSeconds`. */
  z.strictObject({
    status: z.literal("current"),
    epoch: z.number().int().min(1),
    /** Counted by the Host from the moment it sent the request, never from when the answer came. */
    leaseSeconds: z.number().int().min(1),
  }),
  /**
   * The Account has moved this Deployment to another computer at `epoch`. Final: this instance
   * stops starting work for good and its computer becomes an ordinary device.
   */
  z.strictObject({
    status: z.literal("superseded"),
    epoch: z.number().int().min(2),
  }),
]);
export type HostLeaseResponse = z.infer<typeof HostLeaseResponseSchema>;
