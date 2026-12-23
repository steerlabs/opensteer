import { useRef } from "react";

/**
 * What a reader calls the chosen model. An account's list is gone for a moment while its computer
 * comes back or the account is read again, so the name it had stays; an id nobody listed is shown
 * as it is.
 */
export function useModelName(modelId: string | null, listed: string | undefined): string | null {
  const known = useRef<{ readonly modelId: string; readonly name: string } | null>(null);
  if (modelId !== null && listed !== undefined) known.current = { modelId, name: listed };
  return listed ?? (known.current?.modelId === modelId ? known.current!.name : modelId);
}
