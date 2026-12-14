const { win32 } = require("node:path");
const signing = require("./windows-signing.cjs");

// electron-builder calls this hook both while copying extraResources and when signing
// the app, unpacked libraries, uninstaller and NSIS installer. Only pinned trees opt out.
const resourceTree =
  /(?:^|\\)resources\\(app\.asar\.unpacked|personal-runtime|runner|process-supervisor|cloudflared|chrome-native-host|computer-use)\\/iu;

module.exports = async function signWindows({ path }) {
  const tree = resourceTree.exec(win32.normalize(path))?.[1];
  if (!tree || tree.toLowerCase() === "app.asar.unpacked") await signing.signWindowsProgram(path);
};
