import { mountTabs, type Tabs } from "./tabs.js";

const reducedMotion = () =>
  typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * The results switcher: every scenario shares one grid cell, so switching never moves the page.
 * The live scenario plays its short build (cells filling, the bar shrinking) the first time the
 * section scrolls into view and again on every switch.
 */
export function mountResults(section: HTMLElement): Tabs {
  const panels = [...section.querySelectorAll<HTMLElement>(".scenario")];
  const replay = (panel: HTMLElement, mode: "enter" | "switch") => {
    panel.removeAttribute("data-play");
    if (reducedMotion() || !section.hasAttribute("data-live")) return;
    void panel.offsetWidth;
    panel.setAttribute("data-play", mode);
  };
  const show = (index: number, animate = true) => {
    panels.forEach((panel, i) => {
      const on = i === index;
      panel.toggleAttribute("data-on", on);
      panel.toggleAttribute("inert", !on);
      if (on && animate) replay(panel, "switch");
      else if (!on) panel.removeAttribute("data-play");
    });
  };
  const tabs = mountTabs(section.querySelector<HTMLElement>(".utabs")!, show);
  show(tabs.index(), false);

  if (typeof IntersectionObserver === "function") {
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting) return;
        section.setAttribute("data-live", "");
        replay(panels[tabs.index()]!, "enter");
        observer.disconnect();
      },
      { threshold: 0.15 },
    );
    observer.observe(section.querySelector(".results__stage") ?? section);
  } else {
    section.setAttribute("data-live", "");
  }
  return tabs;
}
