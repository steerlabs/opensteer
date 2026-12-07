import { useNavigation } from "@react-navigation/native";
import type { ReactNode } from "react";
import { AsleepMoment } from "../computers/cloud-suggestion.js";

/**
 * Under the gate's own "is asleep" for a Mac Home only: a Cloud Computer keeps agents working
 * while it sleeps. Never for a server or a Cloud Computer.
 */
export function GateAsleepLine(props: {
  readonly deploymentId: string;
  readonly macHome: boolean;
}): ReactNode {
  const navigation = useNavigation();
  if (!props.macHome) return null;
  return (
    <AsleepMoment
      centered
      homeKind="mac"
      line={null}
      lineAlways={false}
      moment={`gate:${props.deploymentId}`}
      onOpenCloudComputer={() => navigation.navigate("CloudComputer")}
    />
  );
}
