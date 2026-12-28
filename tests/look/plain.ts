import { _electron as electron } from "playwright-core";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
const say = (...words: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...words);
const temp = process.env.RUNNER_TEMP!;
const out = path.join(temp, "look", "plain");
const resources = "/Applications/Opensteer.app/Contents/Resources";
const runtime = path.join(resources, "personal-runtime");
const home = "/private/tmp/look/home";
const data = "/private/tmp/look/data";
for (const folder of [out, home, "/private/tmp/look/tmp"]) mkdirSync(folder, { recursive: true });
mkdirSync(data, { recursive: true, mode: 0o700 });
const app = await electron.launch({
  args: [path.join(resources, "app.asar"), "--use-mock-keychain"],
  env: {
    HOME: home, LANG: "en_US.UTF-8", PATH: "/usr/bin:/bin:/usr/sbin:/sbin", SHELL: "/bin/bash",
    TMPDIR: "/private/tmp/look/tmp/", USER: process.env.USER!,
    OPENSTEER_DESKTOP_DATA_DIR: data,
    OPENSTEER_DESKTOP_MODE: "development",
    OPENSTEER_DESKTOP_ACCOUNT_URL: "https://account.look.opensteer.example",
    OPENSTEER_DESKTOP_PORTAL_URL: "https://portal.look.opensteer.example",
    OPENSTEER_DESKTOP_NATIVE_FS_HELPER: path.join(runtime, "bin", "opensteer-native-fs"),
    OPENSTEER_DESKTOP_PERSONAL_RELEASE_DIR: runtime,
  },
  executablePath: createRequire(path.resolve("apps/desktop/package.json"))("electron") as string,
  timeout: 60_000,
});
const lines: string[] = [];
app.process().stderr?.on("data", (chunk: Buffer) => lines.push(chunk.toString()));
app.process().stdout?.on("data", (chunk: Buffer) => lines.push(chunk.toString()));
say("started", await app.evaluate(({ app: it }) => ({ packaged: it.isPackaged, name: it.getName(), version: it.getVersion() })));
const page = await app.firstWindow({ timeout: 60_000 }).catch((error: unknown) => (say(String(error).slice(0, 300)), null));
if (page) {
  await new Promise((resolve) => setTimeout(resolve, 8_000));
  await page.screenshot({ path: path.join(out, "first.png") });
  say("shows", (await page.evaluate(() => document.body.innerText)).replace(/\s+/gu, " ").slice(0, 400));
}
console.log(lines.join("").slice(0, 2_500));
await Promise.race([app.close(), new Promise((resolve) => setTimeout(resolve, 15_000))]);
process.exit(page ? 0 : 1);
