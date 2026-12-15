/**
 * The guest's start as it concerns what a killed microVM keeps: the browser's data is written back
 * to the profile disk after 2 s (not the kernel's 30), set before the profile is mounted, and a
 * kernel that refuses the setting, or a guest with no console, does not stop the start. And the
 * bench (the pool's measurement workload) starts Chromium with the browser runtime's flags where
 * they change what is measured. init.sh's own text is run here with stand-ins for what it calls.
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

const init = readFileSync(path.join(import.meta.dirname, "../guest/init.sh"), "utf8");

function between(start: string, end: string): string {
  const from = init.indexOf(start);
  const to = init.indexOf(end, from);
  expect(from).toBeGreaterThan(-1);
  expect(to).toBeGreaterThan(from);
  return init.slice(from, to);
}

// init.sh from its console probe to the profile's mount, run with stand-ins: /proc/sys and
// /proc/cmdline are files here; `mount` records the stand-in's values at the moment the profile is
// mounted; `sysctl` (another way to say the same) writes the same files; the console is a file, or
// absent as on a guest booted without one; a setting that cannot be written is a kernel that refuses.
function startToMount(given: { procWritable: boolean; console: "present" | "absent" }) {
  const root = mkdtempSync(path.join(tmpdir(), "guest-writeback-"));
  try {
    const bin = path.join(root, "bin");
    mkdirSync(bin);
    const vm = path.join(root, "proc", "sys", "vm");
    mkdirSync(vm, { recursive: true });
    // (A directory where each setting's file would be: a write to it fails for every user, root
    // included, which a read-only folder does not.)
    if (!given.procWritable)
      for (const name of ["dirty_expire_centisecs", "dirty_writeback_centisecs"])
        mkdirSync(path.join(vm, name));
    writeFileSync(path.join(root, "cmdline"), "console=ttyS0 opensteer.mode=runtime");
    const stub = (name: string, body: string) =>
      writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    // (At the profile's mount: the values in force then. Other mounts do nothing here.)
    stub(
      "mount",
      `case "$*" in *"/dev/vdb"*) for n in dirty_expire_centisecs dirty_writeback_centisecs; do cat "${vm}/$n" 2>/dev/null || echo unset; done > "${root}/at-mount" ;; esac; exit 0`,
    );
    stub("mkdir", "exit 0");
    stub(
      "sysctl",
      `for a; do case "$a" in vm.*=*) k=\${a#vm.}; printf '%s\\n' "\${k#*=}" > "${vm}/\${k%%=*}" || exit 1 ;; esac; done`,
    );
    const consoleFile =
      given.console === "absent"
        ? path.join(root, "no-such-device", "console")
        : path.join(root, "console");
    const from = init.indexOf("console=/dev/null");
    const mountLine = 'mount -o noatime /dev/vdb "$profile"';
    const to = init.indexOf("\n", init.indexOf(mountLine)) + 1;
    expect(from).toBeGreaterThan(-1);
    expect(to).toBeGreaterThan(from);
    const script =
      `set -eu\nprofile=${root}/profile\nb=true\n${init.slice(from, to)}\necho reached-the-mount\n`
        .replaceAll("/dev/console", consoleFile)
        .replaceAll('> "$console"', '>> "$console"')
        .replaceAll("/proc/sys/", `${root}/proc/sys/`)
        .replaceAll("/proc/cmdline", path.join(root, "cmdline"))
        .replaceAll("/opensteer/helper &", "true &");
    writeFileSync(path.join(root, "start.sh"), script);
    let status = 0;
    let out = "";
    try {
      out = execFileSync("sh", [path.join(root, "start.sh")], {
        env: { PATH: `${bin}:/usr/bin:/bin` },
        stdio: "pipe",
      }).toString();
    } catch (error) {
      status = (error as { status: number }).status;
    }
    const read = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").trim() : null);
    return {
      status,
      reachedTheMount: out.includes("reached-the-mount"),
      atMount: (read(path.join(root, "at-mount")) ?? "").split("\n"),
      console: read(consoleFile) ?? "",
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("the guest writes the browser's data back after 2 s", () => {
  it("has 2 s and 1 s in force when the profile is mounted, and says nothing when the kernel takes them", () => {
    const taken = startToMount({ procWritable: true, console: "present" });
    expect(taken.status).toBe(0);
    expect(taken.reachedTheMount).toBe(true);
    expect(taken.atMount).toEqual(["200", "100"]);
    expect(taken.console).toBe("");
  });

  it("starts when the kernel refuses the setting, and says so on the console", () => {
    const refused = startToMount({ procWritable: false, console: "present" });
    expect(refused.status).toBe(0);
    expect(refused.reachedTheMount).toBe(true);
    expect(refused.atMount).toEqual(["unset", "unset"]);
    expect(refused.console).toContain("could not set vm.dirty_expire_centisecs");
    expect(refused.console).toContain("could not set vm.dirty_writeback_centisecs");
  });

  it("starts on a guest with no console, as the pool boots it, whether the kernel takes it or not", () => {
    for (const procWritable of [true, false]) {
      const quiet = startToMount({ procWritable, console: "absent" });
      expect(quiet.status).toBe(0);
      expect(quiet.reachedTheMount).toBe(true);
      expect(quiet.atMount).toEqual(procWritable ? ["200", "100"] : ["unset", "unset"]);
    }
  });
});

// init.sh's bench branch, run with stand-ins: `setpriv` writes the command it was given (one
// argument a line), `install` makes the folder, `node` does nothing; the Chromium path and the
// profile are here.
function bench(
  sessionFiles: string[],
  otherFiles: string[],
  options: { includeEncrypted?: boolean } = {},
) {
  const { includeEncrypted = true } = options;
  const root = mkdtempSync(path.join(tmpdir(), "guest-bench-"));
  try {
    const bin = path.join(root, "bin");
    mkdirSync(bin);
    const stub = (name: string, body: string) =>
      writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    // (What the browser is started with, and which tab-restore records it would find then.)
    stub(
      "setpriv",
      `for a in "$@"; do printf '%s\\n' "$a"; done > "${root}/command"; ls "${root}/profile/chromium/Default/Sessions" > "${root}/at-launch"; if [ -d "${root}/profile/chromium/Default/Sessions_Encrypted" ]; then ls "${root}/profile/chromium/Default/Sessions_Encrypted" > "${root}/at-launch-encrypted"; else : > "${root}/at-launch-encrypted"; fi`,
    );
    stub("install", 'for last; do :; done; mkdir -p "$last"');
    stub("node", "exit 0");
    const profile = path.join(root, "profile");
    const sessions = path.join(profile, "chromium", "Default", "Sessions");
    const sessionsEncrypted = path.join(profile, "chromium", "Default", "Sessions_Encrypted");
    mkdirSync(sessions, { recursive: true });
    if (includeEncrypted) mkdirSync(sessionsEncrypted, { recursive: true });
    for (const name of [...sessionFiles, ...otherFiles]) {
      writeFileSync(path.join(sessions, name), "x");
      if (includeEncrypted) writeFileSync(path.join(sessionsEncrypted, name), "x");
    }
    writeFileSync(path.join(profile, "chromium", "Default", "Preferences"), "{}");
    writeFileSync(path.join(root, "chromium-path"), "/opt/chromium/chrome\n");
    const body = between('if [ "$mode" = bench ]; then\n', "\nelse\n").replace(
      'if [ "$mode" = bench ]; then\n',
      "",
    );
    const script =
      `set -eu\nprofile=${profile}\nOPENSTEER_BROWSER_PROXY_URL=http://172.16.0.1:3128\n${body}\nwait\n`
        .replaceAll("/opensteer/chromium-path", path.join(root, "chromium-path"))
        // (The browser's launch run in the foreground: what it finds is taken as it starts, not raced.)
        .replace("--proxy-bypass-list=127.0.0.1 &", "--proxy-bypass-list=127.0.0.1");
    writeFileSync(path.join(root, "bench.sh"), script);
    execFileSync("sh", [path.join(root, "bench.sh")], {
      env: { PATH: `${bin}:/usr/bin:/bin` },
      stdio: "pipe",
    });
    return {
      command: readFileSync(path.join(root, "command"), "utf8").trim().split("\n"),
      atLaunch: readFileSync(path.join(root, "at-launch"), "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .sort(),
      atLaunchEncrypted: readFileSync(path.join(root, "at-launch-encrypted"), "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .sort(),
      profile,
      left: readdirSync(sessions).sort(),
      leftEncrypted: includeEncrypted ? readdirSync(sessionsEncrypted).sort() : [],
      preferences: existsSync(path.join(profile, "chromium", "Default", "Preferences")),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("the bench starts Chromium with the runtime's flags where they change what is measured", () => {
  const records = [
    "Session_13400000000000001",
    "Tabs_13400000000000001",
    "Current Session",
    "Last Session",
    "Current Tabs",
    "Last Tabs",
  ];
  const started = bench(records, ["notes", "Apps_13400000000000001"]);

  it("starts it as the browser's user, with exactly the bench's flags: the field-trial config off and no automation flag", () => {
    expect(started.command.slice(0, 5)).toEqual([
      "--reuid=10001",
      "--regid=10001",
      "--clear-groups",
      "--no-new-privs",
      "/opt/chromium/chrome",
    ]);
    // (Every flag, in order: one dropped, changed or added fails. The folder given is the folder the
    // records are cleaned from.)
    expect(started.command.slice(5)).toEqual([
      `--user-data-dir=${path.join(started.profile, "chromium")}`,
      "--remote-debugging-port=9222",
      "--disable-extensions",
      "--disable-component-extensions-with-background-pages",
      "--disable-component-update",
      "--disable-background-networking",
      "--no-startup-window",
      "--restore-last-session",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-field-trial-config",
      "--disable-blink-features=WebAuth,AutomationControlled",
      "--headless=new",
      "--proxy-server=http://172.16.0.1:3128",
      "--disable-quic",
      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
      "--proxy-bypass-list=127.0.0.1",
    ]);
    expect(started.command).not.toContain("--enable-automation");
  });

  it("deletes the tab-restore records before launch, as the runtime does, and nothing else", () => {
    expect(started.atLaunch).toEqual(["Apps_13400000000000001", "notes"].sort());
    expect(started.atLaunchEncrypted).toEqual(["Apps_13400000000000001", "notes"].sort());
    expect(started.left).toEqual(["Apps_13400000000000001", "notes"].sort());
    expect(started.leftEncrypted).toEqual(["Apps_13400000000000001", "notes"].sort());
    expect(started.preferences).toBe(true);
  });

  it("starts with no records to delete", () => {
    const empty = bench([], [], { includeEncrypted: false });
    expect(empty.left).toEqual([]);
    expect(empty.leftEncrypted).toEqual([]);
  });
});
