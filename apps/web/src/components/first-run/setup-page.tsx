import { useEffect, useRef, useState } from "react";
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
import { HomeSetupStep } from "../devices/home-setup-step.js";
import { SetupAiStep } from "./setup-ai-step.js";
import {
  forgetSetup,
  hasCompletedSetupTelemetry,
  markSetupTelemetryCompleted,
  rememberSetupStep,
  pendingSetupStep,
  setupSteps,
  resumeStep,
} from "./setup-memory.js";
import { usePersonalRemoteAccess } from "@opensteer/client/react";

/** What agents may use here and the AI they use are both the walk's last step: Set up. */
const setupProgress = { journey: "start", step: 2 } as const;

/**
 * Only the computer the agents run on chooses what they may use here: a Mac, a Windows or a Linux
 * computer alike. Another computer is added on its own screen, and this route opened in a browser
 * only sets up AI.
 */
export function SetupPage() {
  const { desktopBridge, desktopDeployment, hostClient, placements, snapshot } = useShell();
  const navigate = useNavigate();
  const onThisComputer =
    desktopBridge !== null &&
    desktopDeployment?.kind === "personal" &&
    desktopDeployment.onThisComputer;
  const deploymentId = onThisComputer ? snapshot.deploymentId : null;
  // Reaching this computer from other devices is desktop main's to keep on; Setup only reports it.
  const remote = usePersonalRemoteAccess(onThisComputer ? hostClient : null);
  const emitOnboardingTelemetryRef = useRef(
    deploymentId === null || !hasCompletedSetupTelemetry(deploymentId),
  );

  const steps = setupSteps({
    onThisComputer,
    accessRules: !!hostClient.accessRulesAvailable?.(),
  });
  const [step, setStep] = useState(() =>
    resumeStep(steps, deploymentId ? pendingSetupStep(deploymentId) : null),
  );
  const review = step === "permissions" && steps.includes("permissions");
  useEffect(() => {
    if (deploymentId) rememberSetupStep(deploymentId, review ? "permissions" : "ai");
  }, [deploymentId, review]);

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
    if (deploymentId) forgetSetup(deploymentId);
    void navigate("/", { replace: true });
  };

  if (review && desktopBridge)
    return (
      <HomeSetupStep
        bridge={desktopBridge}
        emitTelemetry={emitOnboardingTelemetryRef.current}
        onNext={() => setStep("ai")}
        progress={setupProgress}
      />
    );
  return (
    <SetupAiStep
      emitTelemetry={emitOnboardingTelemetryRef.current}
      onBack={
        steps.includes("permissions") && desktopBridge ? () => setStep("permissions") : undefined
      }
      onNext={finish}
      progress={setupProgress}
    />
  );
}
