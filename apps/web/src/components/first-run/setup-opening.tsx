import { LoadingRows } from "../loading-rows.js";
import { SetupFooter, SetupFrame } from "./setup-frame.js";

/**
 * Setup's AI step while the app it set up is still opening: the same frame, title and waiting
 * rows `setup-ai-step.tsx` shows while it looks for AI, so nothing jumps when this computer is
 * ready.
 */
export function SetupOpening() {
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
      progress={{ journey: "start", step: 2 }}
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
