import {
  DesktopLocalExecutionInputSchema,
  DesktopLocalExecutionStatusSchema,
  DesktopStartLocalRunnerInputSchema,
} from "@opensteer/protocol/desktop";
import { DeploymentIdSchema } from "@opensteer/core";
import { DevicePreparedIdentitySchema } from "@opensteer/protocol";
import { z } from "zod";
import {
  assertAuthorizedRenderer,
  bindHomeDeployment,
  trackLocalExecutionRenderer,
  type DesktopBridgeContext,
  type DesktopBridgeHandler,
} from "../context.js";

/**
 * This computer as a device of one Home. A Home's own UI asks only about its own Home
 * (`bindHomeDeployment`): its build never joins this computer to, or removes it from, another.
 */
export const handleGetLocalExecutionStatus =
  (context: DesktopBridgeContext): DesktopBridgeHandler =>
  async (event, envelope) => {
    const caller = assertAuthorizedRenderer(context, event, envelope);
    const parsed = DesktopLocalExecutionInputSchema.parse(envelope.input);
    const deploymentId = bindHomeDeployment(caller, parsed.deploymentId);
    trackLocalExecutionRenderer(context.localExecutionSenders, event.sender, deploymentId);
    return DesktopLocalExecutionStatusSchema.parse(
      await context.options.runner.status(deploymentId),
    );
  };

/**
 * Rechecks right away on the Runners this app runs for other Deployments. The
 * Personal Runner is a separate process with no channel for it, and needs
 * none: every Runner compares its engines with its hello on each heartbeat.
 */
export const handleRecheckLocalEngines =
  (context: DesktopBridgeContext): DesktopBridgeHandler =>
  (event, envelope) => {
    assertAuthorizedRenderer(context, event, envelope);
    context.options.runner.recheckEngines();
  };

export const handleSetUpDevice =
  (context: DesktopBridgeContext): DesktopBridgeHandler =>
  async (event, envelope) => {
    const caller = assertAuthorizedRenderer(context, event, envelope);
    const parsed = DesktopStartLocalRunnerInputSchema.parse(envelope.input);
    return DesktopLocalExecutionStatusSchema.parse(
      await context.options.runner.setUpDevice({
        ...parsed,
        deploymentId: bindHomeDeployment(caller, parsed.deploymentId),
      }),
    );
  };

export const handleLeaveDeployment =
  (context: DesktopBridgeContext): DesktopBridgeHandler =>
  async (event, envelope) => {
    const caller = assertAuthorizedRenderer(context, event, envelope);
    const parsed = DesktopLocalExecutionInputSchema.parse(envelope.input);
    await context.options.runner.leaveDeployment({
      ...parsed,
      deploymentId: bindHomeDeployment(caller, parsed.deploymentId),
    });
  };

export const handlePrepareDeviceSetup =
  (context: DesktopBridgeContext): DesktopBridgeHandler =>
  async (event, envelope) => {
    const caller = assertAuthorizedRenderer(context, event, envelope);
    const parsed = DesktopStartLocalRunnerInputSchema.parse(envelope.input);
    return DevicePreparedIdentitySchema.parse(
      await context.options.runner.prepareDeviceSetup({
        ...parsed,
        deploymentId: bindHomeDeployment(caller, parsed.deploymentId),
      }),
    );
  };

export const handleAccountSignOutPreview =
  (context: DesktopBridgeContext): DesktopBridgeHandler =>
  async (event, envelope) => {
    assertAuthorizedRenderer(context, event, envelope);
    return z
      .array(z.strictObject({ deploymentId: DeploymentIdSchema, name: z.string().min(1).max(120) }))
      .parse(await context.options.runner.accountSignOutPreview());
  };

export const handleRetryDeviceConnection =
  (context: DesktopBridgeContext): DesktopBridgeHandler =>
  async (event, envelope) => {
    const caller = assertAuthorizedRenderer(context, event, envelope);
    const parsed = DesktopLocalExecutionInputSchema.parse(envelope.input);
    await context.options.runner.retryDeviceConnection({
      ...parsed,
      deploymentId: bindHomeDeployment(caller, parsed.deploymentId),
    });
  };
