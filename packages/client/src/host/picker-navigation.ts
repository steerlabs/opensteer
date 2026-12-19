/**
 * Pure keyboard and focus state machine for the model picker, shared across
 * Web/Desktop (and hardware-keyboard tablet/mobile) surfaces.
 *
 * Picking a model with options focuses the docked options column instead of
 * closing the popover, matching T3 Code's smooth model -> effort flow.
 */

export type PickerFocusColumn = "models" | "options";

export interface PickerNavState {
  readonly activeIndex: number;
  readonly focusColumn: PickerFocusColumn;
  readonly optionIndex: number;
}

export type PickerNavAction =
  | { readonly type: "reset"; readonly activeIndex?: number }
  | { readonly type: "move-down" }
  | { readonly type: "move-up" }
  | { readonly type: "move-home" }
  | { readonly type: "move-end" }
  | { readonly type: "hover-model"; readonly index: number }
  | { readonly type: "focus-options" }
  | { readonly type: "focus-models" }
  | { readonly type: "model-picked"; readonly hasOptions: boolean }
  | { readonly type: "escape"; readonly hasQuery: boolean };

export interface PickerNavContext {
  readonly modelCount: number;
  readonly optionCount: number;
}

export interface PickerNavOutcome {
  readonly state: PickerNavState;
  readonly effect: "clear-query" | "close" | "none";
}

export function createPickerNavState(activeIndex = 0): PickerNavState {
  return {
    activeIndex: Math.max(0, activeIndex),
    focusColumn: "models",
    optionIndex: 0,
  };
}

function clampIndex(index: number, count: number): number {
  if (count <= 0) return 0;
  return Math.max(0, Math.min(index, count - 1));
}

export function reducePickerNav(
  state: PickerNavState,
  action: PickerNavAction,
  context: PickerNavContext,
): PickerNavOutcome {
  const { modelCount, optionCount } = context;

  switch (action.type) {
    case "reset":
      return {
        effect: "none",
        state: {
          activeIndex: clampIndex(action.activeIndex ?? 0, modelCount),
          focusColumn: "models",
          optionIndex: 0,
        },
      };

    case "hover-model":
      return {
        effect: "none",
        state: {
          ...state,
          activeIndex: clampIndex(action.index, modelCount),
          focusColumn: "models",
        },
      };

    case "move-down":
      if (state.focusColumn === "options" && optionCount > 0) {
        return {
          effect: "none",
          state: {
            ...state,
            optionIndex: (state.optionIndex + 1) % optionCount,
          },
        };
      }
      if (modelCount <= 0) return { effect: "none", state };
      return {
        effect: "none",
        state: {
          ...state,
          activeIndex: (state.activeIndex + 1) % modelCount,
        },
      };

    case "move-up":
      if (state.focusColumn === "options" && optionCount > 0) {
        return {
          effect: "none",
          state: {
            ...state,
            optionIndex: (state.optionIndex - 1 + optionCount) % optionCount,
          },
        };
      }
      if (modelCount <= 0) return { effect: "none", state };
      return {
        effect: "none",
        state: {
          ...state,
          activeIndex: (state.activeIndex - 1 + modelCount) % modelCount,
        },
      };

    case "move-home":
      if (state.focusColumn === "options") {
        return { effect: "none", state: { ...state, optionIndex: 0 } };
      }
      return { effect: "none", state: { ...state, activeIndex: 0 } };

    case "move-end":
      if (state.focusColumn === "options") {
        return {
          effect: "none",
          state: { ...state, optionIndex: clampIndex(optionCount - 1, optionCount) },
        };
      }
      return {
        effect: "none",
        state: { ...state, activeIndex: clampIndex(modelCount - 1, modelCount) },
      };

    case "focus-options":
      if (optionCount <= 0) return { effect: "none", state };
      return {
        effect: "none",
        state: {
          ...state,
          focusColumn: "options",
          optionIndex: clampIndex(state.optionIndex, optionCount),
        },
      };

    case "focus-models":
      return {
        effect: "none",
        state: {
          ...state,
          focusColumn: "models",
          activeIndex: clampIndex(state.activeIndex, modelCount),
        },
      };

    case "model-picked":
      if (action.hasOptions) {
        return {
          effect: "none",
          state: {
            ...state,
            focusColumn: "options",
            optionIndex: 0,
          },
        };
      }
      return { effect: "close", state };

    case "escape":
      if (state.focusColumn === "options") {
        return {
          effect: "none",
          state: {
            ...state,
            focusColumn: "models",
          },
        };
      }
      if (action.hasQuery) {
        return {
          effect: "clear-query",
          state: {
            ...state,
            activeIndex: 0,
          },
        };
      }
      return { effect: "close", state };
  }
}

/**
 * Maps a `Cmd+1..9` / `Alt+1..9` rail index (1-based) to the corresponding
 * rail entry ID (e.g. `"__favorites__"` or an engine `driverKind`).
 */
export function railShortcutTarget(railIds: readonly string[], digit: number): string | null {
  if (digit < 1 || digit > 9) return null;
  return railIds[digit - 1] ?? null;
}
