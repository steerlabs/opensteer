import "@fontsource-variable/inter";
import "@fontsource-variable/fraunces/opsz.css";
import "@fontsource-variable/fraunces/opsz-italic.css";
import "./fonts/landing.css";
import "./styles/tokens.css";
import "./styles/base.css";
import "./styles/landing.css";
import "./styles/routine.css";
import { mountStory } from "./demo/story/index.js";
import { paintMarks } from "./demo/marks.js";
import { byId } from "./dom.js";
import { deferMount, mountInvoicePreview, startLanding } from "./sections.js";

startLanding();
mountInvoicePreview();
paintMarks();
mountStory();

// Every pane below the hero loads in its own chunk just before scrolling into view.
const handoff = byId("handoff");
deferMount(handoff, async () => (await import("./demo/handoff.js")).mountHandoff(handoff));

const lightsplit = byId("lightsplit");
deferMount(lightsplit, async () =>
  (await import("./demo/lightsplit.js")).mountLightSplit(lightsplit),
);

const stream = byId("stream");
deferMount(stream, async () => {
  (await import("./demo/closeups.js")).mountStream(stream);
});

const controls = byId("controls");
deferMount(controls, async () => (await import("./demo/controls.js")).mountControls(controls));

const devices = byId("devices");
deferMount(devices, async () =>
  (await import("./demo/devices.js")).mountDevices(devices, byId("device-seg")),
);

const cloud = byId("cloud-stack");
deferMount(cloud, async () => {
  const showArtwork = () => {
    cloud.classList.remove("is-live", "is-used");
    cloud.innerHTML = '<div class="cloud__computer"></div>';
  };
  try {
    (await import("./demo/cloud.js")).mountCloud(cloud, showArtwork);
  } catch {
    showArtwork();
  }
});

const ribbon = byId("ribbon");
// Allow more lead time for the physics engine, textures and shaders.
deferMount(ribbon, async () => (await import("./demo/ribbon.js")).mountRibbon(ribbon), 900);
