import type { StaticScreenProps } from "@react-navigation/native";
import type { ReactNode } from "react";
import { DeploymentGate } from "./deployment-gate.js";

export type DeploymentScreenProps = StaticScreenProps<{ readonly deploymentId: string }>;

/** One Home's own page: what it is, its devices, and everything agents may reach through it. */
export function DeploymentScreen(props: DeploymentScreenProps): ReactNode {
  return <DeploymentGate deploymentId={props.route.params.deploymentId} />;
}
