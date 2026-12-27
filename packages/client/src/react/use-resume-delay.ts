import { useEffect, useState } from "react";

/** When Resume replaces Stop, let a second tap land before enabling it. Opening an
 * already stopped agent needs no delay, and Stop must always be available at once. */
export function useResumeDelay(action: "stop" | "resume" | undefined): boolean {
  const [afterStop, setAfterStop] = useState(action === "stop");
  useEffect(() => {
    if (action === "stop") {
      setAfterStop(true);
      return;
    }
    if (!afterStop) return;
    const timer = setTimeout(() => setAfterStop(false), 600);
    return () => clearTimeout(timer);
  }, [action, afterStop]);
  return action === "resume" && afterStop;
}
