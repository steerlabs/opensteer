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

/** What the app did that its own log doesn't say, beside it in the same form. */
const report = (event, fields) =>
  process.stdout.write(`${JSON.stringify({ event: `test.${event}`, ...fields })}\n`);

// Nobody answers what the app asks meanwhile, not even whoever is at this computer.
dialog.showMessageBox = (_parent, { message, signal }) => {
  report("asked", { message });
  return new Promise((resolve) =>
    signal.addEventListener("abort", () => resolve({ response: 1 }), { once: true }),
  );
};
app.relaunch = () => report("relaunched");
const soon = () => new Promise((resolve) => setTimeout(resolve, 100));
/** What the window says once it stops opening, and, where the test names one, a button to press. */
async function look(contents) {
  const ask = (script) => contents.executeJavaScript(script);
  for (;;) {
    const title = await ask(`document.querySelector("h1")?.textContent.trim()`);
    if (title && !title.startsWith("Opening")) {
      report("screen", { title });
      break;
    }
    await soon();
  }
  // A button is there before it can be pressed: the app may still be reading what it hosts.
  const press = process.env.OPENSTEER_TEST_PRESS;
  const pressed = () =>
    ask(
      `(() => { const node = [...document.querySelectorAll("button")].find((one) => !one.disabled && one.textContent.trim() === ${JSON.stringify(press)}); node?.click(); return Boolean(node); })()`,
    );
  while (press && !(await pressed())) await soon();
}
app.on("web-contents-created", (_event, contents) => {
  contents.on("did-finish-load", () => {
    if (!contents.getURL().startsWith("app://")) return;
    // The app may be told to end while this looks, and takes its window with it.
    look(contents).catch(() => undefined);
  });
});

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
