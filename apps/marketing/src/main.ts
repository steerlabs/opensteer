import "@fontsource-variable/inter";
import "@fontsource-variable/fraunces/opsz.css";
import "@fontsource-variable/fraunces/opsz-italic.css";
import "./styles/tokens.css";
import "./styles/base.css";
import "./styles/site.css";
import "./styles/sections.css";
import { mountFleet } from "./demo/fleet.js";
import { paintIcons } from "./demo/icons.js";
import { byId } from "./dom.js";
import { startSections } from "./sections.js";

startSections();
mountFleet(byId("fleet"));
paintIcons();

/**
 * Code-splits below-the-fold interactive demos so initial parse, CSS, and paint focus purely on
 * the hero and film, while mounting each section well before it scrolls into view (or on idle).
 */
function deferMount(el: HTMLElement, loader: () => Promise<void>): void {
  let loaded = false;
  const run = (): void => {
    if (loaded) return;
    loaded = true;
    void loader();
  };
  if ("IntersectionObserver" in window) {
    const io = new IntersectionObserver(
      (entries) => {
        if (!entries[0]?.isIntersecting) return;
        io.disconnect();
        run();
      },
      { rootMargin: "700px 0px" },
    );
    io.observe(el);
  } else {
    run();
  }
}

const whyEl = byId("why-demo");
const collabEl = byId("collab");
const aisEl = byId("ais");
const accessEl = byId("access");
const approveEl = byId("approve");

deferMount(whyEl, async () => {
  const { mountWhy } = await import("./demo/why.js");
  mountWhy(whyEl);
});
deferMount(collabEl, async () => {
  const { mountCollaborate } = await import("./demo/collaborate.js");
  mountCollaborate(collabEl);
});
deferMount(aisEl, async () => {
  const { mountAis } = await import("./demo/ais.js");
  mountAis(aisEl);
});
deferMount(accessEl, async () => {
  const { mountAccess, mountApprove } = await import("./demo/control.js");
  mountAccess(accessEl);
  mountApprove(approveEl);
});

for (const button of document.querySelectorAll<HTMLButtonElement>("[data-copy]")) {
  button.addEventListener("click", () => {
    const label = button.querySelector("span");
    void navigator.clipboard.writeText(button.dataset["copy"] ?? "").then(() => {
      if (label) label.textContent = "Copied";
      button.classList.add("is-copied");
      window.setTimeout(() => {
        if (label) label.textContent = "Copy";
        button.classList.remove("is-copied");
      }, 1600);
    });
  });
}
