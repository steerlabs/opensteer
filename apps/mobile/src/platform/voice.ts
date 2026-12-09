import { NativeModules } from "react-native";
import { loadVoiceMediaPort } from "./voice-adapter.js";

// Requiring WebRTC evaluates native event emitters. A binary built without the
// module must check for it before even evaluating the package.
export const voiceMediaPort = loadVoiceMediaPort(
  Boolean(NativeModules.WebRTCModule),
  () => require("react-native-webrtc") as typeof import("react-native-webrtc"),
);
