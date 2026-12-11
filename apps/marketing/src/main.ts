import "@fontsource-variable/inter";
import "@fontsource-variable/fraunces/opsz.css";
import "@fontsource-variable/fraunces/opsz-italic.css";
import "./styles/tokens.css";
import "./styles/base.css";
import "./styles/landing.css";
import { mountStory } from "./demo/story/index.js";
import { paintMarks } from "./demo/marks.js";
import { byId } from "./dom.js";
import { deferMount, startLanding } from "./sections.js";

startLanding();
paintMarks();
mountStory();

// Every pane below the hero loads in its own chunk just before scrolling into view.
const handoff = byId("handoff");
deferMount(handoff, async () => (await import("./demo/handoff.js")).mountHandoff(handoff));

const lightsplit = byId("lightsplit");
deferMount(lightsplit, async () =>
  (await import("./demo/lightsplit.js")).mountLightSplit(lightsplit),
);

const gallery = byId("gallery");
deferMount(gallery, async () =>
  (await import("./demo/gallery.js")).mountGallery(gallery, byId("gal-tabs")),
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

const ribbon = byId("ribbon");
deferMount(ribbon, async () => (await import("./demo/ribbon.js")).mountRibbon(ribbon));
