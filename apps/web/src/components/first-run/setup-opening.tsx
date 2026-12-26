import type { DesktopDeploymentSummary } from "@opensteer/protocol/desktop";
import { LoadingRows } from "../loading-rows.js";
import { SetupFooter, SetupFrame, type SetupProgress } from "./setup-frame.js";
import { pendingSetupStep, resumeStep, setupSteps } from "./setup-memory.js";

const progress = { journey: "start", step: 2 } as const satisfies SetupProgress;

/**
 * The step setup opens on while the app it set up is still opening: the frame, title and waiting
 * rows that step itself starts with (`home-setup-step.tsx`, `setup-ai-step.tsx`), so nothing jumps
 * when this computer is ready.
 */
export function SetupOpening({
  deployment = null,
}: {
  readonly deployment?: Pick<DesktopDeploymentSummary, "id" | "onThisComputer"> | null;
}) {
  const here = deployment?.onThisComputer ? deployment.id : null;
  if (resumeStep(setupSteps(here !== null), here && pendingSetupStep(here)) === "permissions")
    return (
      <SetupFrame
        progress={progress}
        stepKey="home-access"
        title="What can agents use on this computer?"
        width="wide"
      >
        <LoadingRows label="Loading access settings" rows={4} />
      </SetupFrame>
    );
  return (
    <SetupFrame
      description="Sign in to one you already pay for."
      footer={
        <SetupFooter
          action={
            <button className="btn btn--primary" disabled type="button">
              Finish setup
            </button>
          }
        />
      }
      progress={progress}
      stepKey="ai"
      title="Which AI should your agents use?"
      width="wide"
    >
      <div className="setup-ai">
        <LoadingRows label="Looking for AI" rows={2} />
      </div>
    </SetupFrame>
  );
}
