/**
 * What every Electron built for a test starts with.
 *
 * A test's Electron keeps its secrets under Chromium's mock keychain, never the login keychain of
 * whoever runs it. An unsigned Electron asking for a real key makes macOS prompt for the person's
 * password; with nobody there to answer, that request stays with the Mac's keychain service after
 * the test is gone, and has slowed every other app's keychain to a standstill until a restart.
 * It is in the build, not in each test, so that no test can leave it out.
 */
export const electronSmokeBanner = {
  js: [
    "import { createRequire as __smokeCreateRequire } from 'node:module';",
    "const require = __smokeCreateRequire(import.meta.url);",
    "if (process.type === 'browser') require('electron').app.commandLine.appendSwitch('use-mock-keychain');",
  ].join(" "),
};
