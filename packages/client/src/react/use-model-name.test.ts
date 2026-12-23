// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { useModelName } from "./use-model-name.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it("keeps a model's name while its account is read again, and never lends it to another", () => {
  const root = createRoot(document.createElement("div"));
  let shown: string | null = null;
  function Label(props: { modelId: string | null; listed?: string }) {
    shown = useModelName(props.modelId, props.listed);
    return null;
  }
  const draw = (modelId: string | null, listed?: string) => {
    act(() => root.render(createElement(Label, { modelId, ...(listed ? { listed } : {}) })));
    return shown;
  };
  expect(draw("gpt-6-luna")).toBe("gpt-6-luna");
  expect(draw("gpt-6-luna", "GPT-6-Luna")).toBe("GPT-6-Luna");
  expect(draw("gpt-6-luna")).toBe("GPT-6-Luna");
  expect(draw("gpt-6.2-sol")).toBe("gpt-6.2-sol");
  expect(draw(null)).toBeNull();
  act(() => root.unmount());
});
