import { DeploymentIdSchema, type DeploymentId } from "@opensteer/core";
import type { ExpressionBuilder, Selectable } from "kysely";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";
import type { CloudComputerTable } from "./tables.js";

/*
 * Whose Opensteer a Cloud Computer has. A Home that booted has only said it: until its signed
 * claim, or a completed move, the name in `deployment_id` may be anybody's. Every look-up that
 * could reach another person's rows goes through one of these two.
 */

/** The Opensteer this computer has proven to run. */
export function provenDeployment(
  row: Pick<Selectable<CloudComputerTable>, "deploymentId" | "bootstrapReceiptAt"> | undefined,
): DeploymentId | undefined {
  return row?.deploymentId && row.bootstrapReceiptAt
    ? DeploymentIdSchema.parse(row.deploymentId)
    : undefined;
}

/** The computers that have proven to run this Opensteer. */
export function provenToRun(deploymentId: DeploymentId) {
  return (eb: ExpressionBuilder<ControlPlaneDatabaseSchema, "cloudComputers">) =>
    eb.and([
      eb("cloudComputers.deploymentId", "=", deploymentId),
      eb("cloudComputers.bootstrapReceiptAt", "is not", null),
    ]);
}
