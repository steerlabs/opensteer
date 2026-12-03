// The guest half of the pool agent's control channel, on vsock port 1024.
// One command per connection from the host (CID 2): 'P' ping, 'S' sync the
// filesystems, 'T' + two little-endian int64 (seconds, nanoseconds) set the
// wall clock, 'Q' close (the browser and everything else end, the profile disk
// is unmounted; terminal: the host ends the VM next). The answer is the single
// byte 'K'. It reads nothing else and sends nothing else, so the host never
// parses guest data.
#define _GNU_SOURCE
#include <errno.h>
#include <dirent.h>
#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/mount.h>
#include <sys/stat.h>
#include <linux/vm_sockets.h>
#include <stdint.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/sysmacros.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

static int read_full(int fd, unsigned char *buffer, size_t length) {
  size_t done = 0;
  while (done < length) {
    ssize_t n = read(fd, buffer + done, length - done);
    if (n < 0 && errno == EINTR) continue;
    if (n <= 0) return -1;
    done += (size_t)n;
  }
  return 0;
}

static int64_t le64(const unsigned char *bytes) {
  uint64_t value = 0;
  for (int i = 7; i >= 0; i--) value = (value << 8) | bytes[i];
  return (int64_t)value;
}

/*
 * The instance's bridge token (pool-runtime-in-guest.md, decision 3): written to tmpfs for the
 * runtime's user alone, replaced atomically. The same token after a restore rewrites the same
 * file. It is never echoed back: the answer is the one fixed byte.
 */
static int store_token(const unsigned char *token) {
  char hex[65];
  for (int i = 0; i < 32; i++) snprintf(hex + 2 * i, 3, "%02x", token[i]);
  mkdir("/run/secrets", 0711);
  int fd = open("/run/secrets/.browser_token", O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC | O_NOFOLLOW, 0400);
  if (fd < 0) return -1;
  int ok = write(fd, hex, 64) == 64 && fchown(fd, 10001, 10001) == 0 && fchmod(fd, 0400) == 0;
  if (close(fd) != 0) ok = 0;
  if (!ok) return -1;
  return rename("/run/secrets/.browser_token", "/run/secrets/browser_token");
}

static const char *const profile = "/var/lib/opensteer/browser";

enum { browser_uid = 10001 };

// A process's parent and real uid, from /proc/<pid>/status; -1 when it is gone.
static int owner_of(long pid, long *parent) {
  char path[64], line[128];
  snprintf(path, sizeof path, "/proc/%ld/status", pid);
  FILE *status = fopen(path, "re");
  if (!status) return -1;
  int uid = -1;
  *parent = 0;
  while (fgets(line, sizeof line, status)) {
    if (!strncmp(line, "PPid:", 5)) *parent = strtol(line + 5, NULL, 10);
    if (!strncmp(line, "Uid:", 4)) uid = (int)strtol(line + 4, NULL, 10);
  }
  fclose(status);
  return uid;
}

// The user processes still running (not PID 1, not this helper, not kernel threads, which have
// no command line, and not zombies, which wait for PID 1 to reap them). `browser_only` counts
// only the browser user's; `signal` (if not 0) is sent to the browser user's top processes, those
// whose parent is not the browser user's (the runtime, which closes the browser it started).
static int still_running(int browser_only, int signal) {
  DIR *proc = opendir("/proc");
  if (!proc) return 0;
  int running = 0;
  for (struct dirent *entry; (entry = readdir(proc));) {
    long pid = strtol(entry->d_name, NULL, 10);
    if (pid <= 1 || pid == (long)getpid()) continue;
    char path[64], probe, stat[256] = {0};
    snprintf(path, sizeof path, "/proc/%ld/cmdline", pid);
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    int user = fd >= 0 && read(fd, &probe, 1) == 1;
    if (fd >= 0) close(fd);
    if (!user) continue;
    snprintf(path, sizeof path, "/proc/%ld/stat", pid);
    fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd >= 0) {
      (void)!read(fd, stat, sizeof stat - 1);
      close(fd);
    }
    const char *state = strrchr(stat, ')');
    if (state && state[1] == ' ' && state[2] == 'Z') continue;
    long parent;
    int uid = owner_of(pid, &parent);
    if (browser_only && uid != browser_uid) continue;
    if (signal) {
      long grandparent;
      if (uid == browser_uid && owner_of(parent, &grandparent) != browser_uid) kill((pid_t)pid, signal);
      continue;
    }
    running++;
  }
  closedir(proc);
  return running;
}

// Every mount of the profile disk's device (the disk itself, and any bind of a file on it),
// innermost first.
static int unmount_profile(void) {
  struct stat disk;
  if (stat(profile, &disk) != 0) return -1;
  FILE *mounts = fopen("/proc/self/mountinfo", "re");
  if (!mounts) return -1;
  char line[1024], points[16][256];
  int found = 0;
  while (found < 16 && fgets(line, sizeof line, mounts)) {
    unsigned major, minor;
    char point[256];
    if (sscanf(line, "%*u %*u %u:%u %*s %255s", &major, &minor, point) != 3) continue;
    if (makedev(major, minor) == disk.st_dev) snprintf(points[found++], sizeof points[0], "%s", point);
  }
  fclose(mounts);
  int ok = found > 0;
  for (int i = found - 1; i >= 0; i--)
    if (umount2(points[i], 0) != 0) ok = 0;
  return ok ? 0 : -1;
}

// Close: the browser user's top processes (the browser runtime) are asked to end first, and given
// up to three seconds to close the browser they started and write its session; then everything
// else but PID 1 and this helper is asked to end, and what is left after a second is ended; then
// the profile disk is unmounted, so its file system is clean, not merely synced, when the host
// ends the VM.
static int close_guest(void) {
  still_running(1, SIGTERM);
  for (int attempt = 0; attempt < 60 && still_running(1, 0); attempt++) usleep(50000);
  kill(-1, SIGTERM);
  for (int attempt = 0; attempt < 20 && still_running(0, 0); attempt++) usleep(50000);
  if (still_running(0, 0)) {
    kill(-1, SIGKILL);
    for (int attempt = 0; attempt < 20 && still_running(0, 0); attempt++) usleep(50000);
  }
  sync();
  return unmount_profile();
}

static void serve(int client) {
  struct timeval limit = {.tv_sec = 2, .tv_usec = 0};
  setsockopt(client, SOL_SOCKET, SO_RCVTIMEO, &limit, sizeof limit);
  unsigned char command;
  if (read_full(client, &command, 1) != 0) return;
  int ok = 0;
  if (command == 'P') {
    ok = 1;
  } else if (command == 'S') {
    sync();
    ok = 1;
  } else if (command == 'B') {
    unsigned char token[32];
    if (read_full(client, token, sizeof token) != 0) return;
    ok = store_token(token) == 0;
    memset(token, 0, sizeof token);
  } else if (command == 'Q') {
    ok = close_guest() == 0;
  } else if (command == 'T') {
    unsigned char payload[16];
    if (read_full(client, payload, sizeof payload) != 0) return;
    struct timespec now = {.tv_sec = (time_t)le64(payload), .tv_nsec = (long)le64(payload + 8)};
    if (now.tv_sec > 1700000000 && now.tv_nsec >= 0 && now.tv_nsec < 1000000000)
      ok = clock_settime(CLOCK_REALTIME, &now) == 0;
  }
  if (ok) {
    const char answer = 'K';
    (void)!write(client, &answer, 1);
  }
}

int main(void) {
  int listener = socket(AF_VSOCK, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (listener < 0) return 1;
  struct sockaddr_vm address;
  memset(&address, 0, sizeof address);
  address.svm_family = AF_VSOCK;
  address.svm_cid = VMADDR_CID_ANY;
  address.svm_port = 1024;
  if (bind(listener, (struct sockaddr *)&address, sizeof address) != 0) return 1;
  if (listen(listener, 4) != 0) return 1;
  for (;;) {
    struct sockaddr_vm peer;
    socklen_t size = sizeof peer;
    int client = accept4(listener, (struct sockaddr *)&peer, &size, SOCK_CLOEXEC);
    if (client < 0) {
      if (errno == EINTR) continue;
      usleep(10000);
      continue;
    }
    // Only the host may command the guest.
    if (peer.svm_cid == VMADDR_CID_HOST) serve(client);
    close(client);
  }
}
