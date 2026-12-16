import "@fontsource-variable/inter";
import "@fontsource-variable/fraunces/opsz.css";
import "../fonts/landing.css";
import "../styles/tokens.css";
import "../styles/base.css";
import "./page.css";
import { mountCampus } from "./campus.js";
import { mountPage } from "./page.js";

void mountCampus(document.querySelector<HTMLElement>(".campus")!).catch(() => {
  // The static panorama remains visible if WebGL or the scene bundle is unavailable.
});
mountPage();
