import { useEffect, useRef } from "react";
import { useNavigate } from "react-router";
import {
  bucketTelemetryCount,
  type TelemetryPhoneMode,
} from "@opensteer/control-plane-protocol/telemetry";
import {
  acknowledgeDesktopTelemetryNotice,
  recordDesktopTelemetry,
} from "../../desktop/telemetry-store.js";
import { useShell } from "../app-shell.js";
import { readMacosGrants } from "../devices/macos-permission-rows.js";
import { SetupAiStep } from "./setup-ai-step.js";
import {
  forgetSetup,
  hasCompletedSetupTelemetry,
  markSetupTelemetryCompleted,
  rememberSetupStep,
} from "./setup-memory.js";
import { usePersonalRemoteAccess } from "@opensteer/client/react";
import { useWebRemoteAccess } from "../../account/remote-access-port.js";
import { forgetRemoteAccessOnStart, useRemoteAccessOnStart } from "./remote-access-on-start.js";

/**
 * First-run setup: confirm or connect an AI engine, then go straight into Home.
 * OS permissions and adding devices happen on demand or in Settings → Set up Opensteer.
 */
export function SetupPage() {
  const { deploymentAccess, desktopBridge, desktopDeployment, hostClient, placements, snapshot } =
    useShell();
  const navigate = useNavigate();
  const onThisComputer =
    desktopBridge !== null &&
    desktopDeployment?.kind === "personal" &&
    desktopDeployment.onThisComputer;
  const deploymentId = onThisComputer ? snapshot.deploymentId : null;
  const remote = usePersonalRemoteAccess(onThisComputer ? hostClient : null);
  const connect = useWebRemoteAccess(remote);
  useRemoteAccessOnStart(deploymentId, deploymentAccess?.account ?? null, connect);
  const emitOnboardingTelemetryRef = useRef(
    deploymentId === null || !hasCompletedSetupTelemetry(deploymentId),
  );

  useEffect(() => {
    if (deploymentId) rememberSetupStep(deploymentId, "ai");
  }, [deploymentId]);

  const finish = () => {
    void acknowledgeDesktopTelemetryNotice(desktopBridge?.telemetry).catch(() => undefined);
    if (emitOnboardingTelemetryRef.current) {
      emitOnboardingTelemetryRef.current = false;
      if (deploymentId) markSetupTelemetryCompleted(deploymentId);
      const readyAiCount = placements.filter(
        (placement) =>
          placement.environmentKind === "main" &&
          placement.availability !== "disabled" &&
          placement.available,
      ).length;
      const accessMode = remote.status?.access.mode;
      const phoneMode: TelemetryPhoneMode =
        accessMode === "connect" ? "connect" : accessMode === "private" ? "address" : "skipped";
      const emitFinished = (grantedCount: number) => {
        recordDesktopTelemetry(
          {
            name: "onboarding_finished",
            properties: {
              aiReadyCountBucket: bucketTelemetryCount(readyAiCount),
              permissionsGrantedCount: Math.max(0, Math.min(10, grantedCount)),
              phoneMode,
              phonePaired: false,
            },
          },
          desktopBridge?.telemetry,
        );
      };
      if (desktopBridge) {
        void readMacosGrants(desktopBridge).then(
          (grants) => {
            emitFinished(
              grants
                ? (grants.accessibility ? 1 : 0) +
                    (grants.screenRecording ? 1 : 0) +
                    (grants.fullDiskAccess ? 1 : 0)
                : 0,
            );
          },
          () => emitFinished(0),
        );
      } else {
        emitFinished(0);
      }
    }
    forgetRemoteAccessOnStart();
    if (deploymentId) forgetSetup(deploymentId);
    void navigate("/", { replace: true });
  };

  return (
    <SetupAiStep
      emitTelemetry={emitOnboardingTelemetryRef.current}
      onNext={finish}
      progress={{ count: 1, index: 0 }}
    />
  );
}
