import { useEffect, useReducer, type ComponentType, type ReactNode } from "react";
import { InlineFailure } from "./notice.js";

/** Tries this many times, with a pause that doubles, before it says that the code is missing. */
const attempts = 4;
const firstPauseMs = 1_000;

interface Part {
  /** Starts the download, or joins the one under way. Settles once the code is here or given up. */
  readonly fetch: () => Promise<void>;
  readonly here: () => boolean;
}
const parts: Part[] = [];

/**
 * A part of the app whose code is not in the first download, which on a weak line is what a person
 * waits for before they see anything. Once its code is here it draws at once, in the same render:
 * `lazy` would show its fallback for a moment even then. `loadTheRest` brings every such part soon
 * after the app has started, so opening one waits only where the line is slow.
 *
 * `waiting` is drawn until then, with the same props.
 */
export function later<Props extends object>(
  load: () => Promise<ComponentType<Props>>,
  waiting?: ComponentType<Props>,
): ComponentType<Props> & Part {
  let Loaded: ComponentType<Props> | null = null;
  let missing = false;
  let loading: Promise<void> | null = null;
  const tryFor = async (left: number, pauseMs: number): Promise<void> => {
    try {
      Loaded = await load();
      missing = false;
    } catch {
      if (left <= 1) {
        missing = true;
        // The next one to ask tries again.
        loading = null;
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, pauseMs));
      return tryFor(left - 1, pauseMs * 2);
    }
  };
  const fetch = () => (loading ??= tryFor(attempts, firstPauseMs));
  const Waiting = waiting;
  function Later(props: Props): ReactNode {
    const [, redraw] = useReducer((count: number) => count + 1, 0);
    useEffect(() => {
      if (Loaded) return;
      let shown = true;
      void fetch().then(() => {
        if (shown) redraw();
      });
      return () => {
        shown = false;
      };
    }, []);
    if (Loaded) return <Loaded {...props} />;
    if (missing)
      return (
        <InlineFailure action={{ label: "Reload", run: () => window.location.reload() }}>
          This part of Opensteer couldn’t load. Check your connection, then reload.
        </InlineFailure>
      );
    return Waiting ? <Waiting {...props} /> : null;
  }
  const part = Object.assign(Later, { fetch, here: () => Loaded !== null });
  parts.push(part);
  return part;
}

/** One after the other, so that on a weak line they never crowd out what the person is doing. */
export async function loadTheRest(): Promise<void> {
  for (const part of parts) await part.fetch();
}
