// TRIAL ONLY. Two copies of the app share one throwaway Mac, each as a computer of its own: its
// home folder is $HOME, also where the app asks macOS for it, and Chromium's key is not kept in the
// Mac's one keychain. Everything else is the app as it is.
import { app } from "electron";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";

const account = os.userInfo;
os.userInfo = (...options) => ({
  ...account(...options),
  homedir: process.env.HOME,
  shell: "/bin/bash",
});
syncBuiltinESMExports();
app.commandLine.appendSwitch("use-mock-keychain");
await import(process.env.LOOK_MAIN ?? "./main.js");
