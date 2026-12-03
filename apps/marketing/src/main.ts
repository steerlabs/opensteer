import "@fontsource-variable/inter";
import "@fontsource-variable/fraunces/opsz.css";
import "@fontsource-variable/fraunces/opsz-italic.css";
import "./styles/tokens.css";
import "./styles/base.css";
import "./styles/site.css";
import "./styles/sections.css";
import { mountAis } from "./demo/ais.js";
import { mountCollaborate } from "./demo/collaborate.js";
import { mountAccess, mountApprove } from "./demo/control.js";
import { mountFleet } from "./demo/fleet.js";
import { paintIcons } from "./demo/icons.js";
import { mountWhy } from "./demo/why.js";
import { byId } from "./dom.js";
import { startSections } from "./sections.js";

startSections();
mountFleet(byId("fleet"));
paintIcons();
mountWhy(byId("why-demo"));
mountCollaborate(byId("collab"));
mountAis(byId("ais"));
mountAccess(byId("access"));
mountApprove(byId("approve"));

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
