import { lazy, Suspense } from "react";
import { useShell } from "../app-shell.js";

/* Whoever has no company loads this and nothing of the company's screens. */

export const CompanyGate = lazy(() => import("./company-gate.js"));

function notice(name: "CompanyEndedNotice" | "CompanyHeldNotice") {
  const Notice = lazy(async () => ({ default: (await import("./company-notices.js"))[name] }));
  return function CompanyNotice() {
    return useShell().snapshot.company ? (
      <Suspense fallback={null}>
        <Notice />
      </Suspense>
    ) : null;
  };
}
export const CompanyEndedNotice = notice("CompanyEndedNotice");
export const CompanyHeldNotice = notice("CompanyHeldNotice");
