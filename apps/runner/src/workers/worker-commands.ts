import { terminationGraceMs, killSettleMs } from "../runtime/termination.js";

export const cleanupConcurrency = 4;

// The connection is already open. Allow four seconds for scheduling, sudo and the receipt.
export const cleanupMs = terminationGraceMs + killSettleMs + 4000;

// Memory admission can lower this further. Allow four interactive runs
// per CPU and leave 15s of the 60s unit stop budget for release and teardown.
export function workerRunLimit(vcpus = 2) {
  return Math.min(4 * vcpus, cleanupConcurrency * Math.floor(45_000 / cleanupMs));
}

// Move the login shell itself, preserving its mount namespace across exec.
// A setsid or a double fork cannot escape this group.
export function enterGroup(token: string) {
  const group = "/sys/fs/cgroup/opensteer-" + token;
  return `set -e
sudo -n /bin/sh -ec '
mkdir ${group}
test -f ${group}/cgroup.kill
echo "$1" > ${group}/cgroup.procs
' sh "$$"`;
}

// Use pidfds so a recycled PID can never send TERM to another Run. Only
// removal of the empty cgroup proves containment. SSH must return its
// explicit receipt, even when there was no group (e.g. a failed startup).
export function cleanGroup(token: string, graceMs = terminationGraceMs) {
  return `set -e
sudo -n /usr/bin/python3 -I -c '
import os, signal, time
from pathlib import Path
group = Path("/sys/fs/cgroup/opensteer-${token}")
oom = peak = available = 0
stat = ""
try:
    group.stat()
except FileNotFoundError:
    Path("/sys/fs/cgroup/cgroup.controllers").stat()
else:
    procs = group / "cgroup.procs"
    for pid in procs.read_text().split():
        try:
            fd = os.pidfd_open(int(pid))
            try:
                if Path("/proc", pid, "cgroup").read_text().strip() == "0::/" + group.name:
                    signal.pidfd_send_signal(fd, signal.SIGTERM)
            finally:
                os.close(fd)
        except (FileNotFoundError, ProcessLookupError):
            pass
    deadline = time.monotonic() + ${graceMs / 1000}
    while procs.read_text() and time.monotonic() < deadline:
        time.sleep(0.05)
    (group / "cgroup.kill").write_text("1")
    deadline = time.monotonic() + ${killSettleMs / 1000}
    while "populated 1" in (group / "cgroup.events").read_text() and time.monotonic() < deadline:
        time.sleep(0.05)
    try:
        oom = int(dict(line.split() for line in (group / "memory.events").read_text().splitlines())["oom_kill"])
    except (OSError, KeyError, ValueError):
        pass
    try:
        peak = int((group / "memory.peak").read_text())
    except (OSError, ValueError):
        pass
    try:
        stat = (group / "memory.stat").read_text()
        available = int(Path("/proc/meminfo").read_text().split("MemAvailable:")[1].split()[0])
    except (OSError, IndexError, ValueError):
        pass
    group.rmdir()
print("empty", oom, peak)
print(available)
print(stat)
'
# No stream or exit status from private disk cleanup can hold SSH open.
sudo -n rm -rf --one-file-system -- "\${PCC_PRIVATE_DIR:?}/opensteer/${token}" </dev/null >/dev/null 2>&1 &`;
}
