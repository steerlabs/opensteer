import { paintMarks } from "../demo/marks.js";
import { mountControls } from "./controls.js";
import { ENTERPRISE_MARK } from "./marks.js";
import { mountModels } from "./models.js";
import { mountNav } from "./nav.js";
import { mountResults } from "./results.js";

/** Plays the deployment illustrations once, the first time they scroll into view. */
function revealPillars(pillars: HTMLElement | null) {
  if (!pillars) return;
  if (typeof IntersectionObserver !== "function") {
    pillars.classList.add("is-in");
    return;
  }
  const observer = new IntersectionObserver(
    ([entry]) => {
      if (!entry?.isIntersecting) return;
      pillars.classList.add("is-in");
      observer.disconnect();
    },
    { threshold: 0.35 },
  );
  observer.observe(pillars);
}

/**
 * Everything below the hero: marks, nav state and the three interactive examples. Each switcher
 * keeps its own indicator placed as fonts load and the layout changes.
 */
export function mountPage(doc: Document = document) {
  paintMarks(doc, ENTERPRISE_MARK);
  mountNav(doc);
  const results = mountResults(doc.querySelector<HTMLElement>("#results")!);
  const controls = mountControls(doc.querySelector<HTMLElement>("#controls .sheet")!);
  const models = mountModels(doc.querySelector<HTMLElement>("#models")!);
  revealPillars(doc.querySelector<HTMLElement>(".pillars"));
  return { results, controls, models };
}
