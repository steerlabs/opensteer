/**
 * Loaded into a test's Electron before the app (`electron --require`): the operating system's key,
 * answering when and how the test says. It replaces what the app calls, so no real keychain is
 * ever asked, whoever's computer this runs on.
 *
 * As Electron does, it reads the key once and keeps the answer, a refusal too, and says encryption
 * is available either way.
 */
const { app, dialog, safeStorage } = require("electron");

// Chromium asks for the same key by itself, for cookies.
app.commandLine.appendSwitch("use-mock-keychain");

// Nobody answers what the app asks meanwhile, not even whoever is at this computer.
dialog.showMessageBox = (_parent, { signal }) =>
  new Promise((resolve) =>
    signal.addEventListener("abort", () => resolve({ response: 1 }), { once: true }),
  );

const answer = process.env.OPENSTEER_TEST_KEYCHAIN;
let read;
const key = () =>
  (read ??= new Promise((resolve, reject) => {
    if (answer === "refused") reject(new Error("The person chose Deny."));
    else if (answer !== "never") setTimeout(resolve, Number(answer));
  }));

Object.assign(safeStorage, {
  isAsyncEncryptionAvailable: () =>
    key().then(
      () => true,
      () => true,
    ),
  encryptStringAsync: (text) => key().then(() => Buffer.from(text, "utf8")),
  decryptStringAsync: (bytes) =>
    key().then(() => ({ result: bytes.toString("utf8"), shouldReEncrypt: false })),
  getSelectedStorageBackend: () => "gnome_libsecret",
});
