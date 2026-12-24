/** Loaded when the camera is first opened, so its code costs a launch nothing. */
export const loadCameraPanel = () =>
  require("./camera-panel.js") as typeof import("./camera-panel.js");
