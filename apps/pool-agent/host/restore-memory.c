// Puts a saved guest's memory back for Firecracker's userfaultfd restore (mem_backend Uffd),
// before the guest's vCPUs run, so that the guest's memory is ordinary anonymous memory again:
// the host's khugepaged makes it 2 MiB pages once more, as it was before the save. (Firecracker's
// File restore maps the saved file privately instead; the guest then runs on 4 KiB pages for the
// rest of its life, at several times the cost of every first touch of memory.)
//
//   restore-memory <snap directory> <memory file> <uid>   (as root; stdin: "go" once loaded)
//
// 1. As root, and only to reach what the slot's user cannot: opens <memory file> (the saved
//    image, root's, under the agent's saved-state root: a regular file with one link, never
//    through a link) and <snap directory> (the jail's snap/, the slot user's); leaves the host's
//    network (a new, empty network namespace) and is confined to that directory (chroot).
// 2. Becomes <uid> (the slot's VMM user), with no supplementary groups, no capability and no way
//    to gain one, ending if the agent ends; only then binds snap/uffd.sock, as that user.
// 3. With a seccomp filter that allows only what follows, takes Firecracker's handshake on the
//    socket (its guest memory regions, which must tile the file exactly, and the userfaultfd of
//    exactly that memory); while Firecracker loads, gives it each page it touches, with its 2 MiB
//    piece.
// 4. On "go" (the load returned; the vCPUs have not run), copies every other non-zero 2 MiB
//    piece in through the userfaultfd (UFFDIO_COPY: into that VMM's registered memory and
//    nowhere else; a page already present, such as one Firecracker touched while it loaded, is
//    never written over), unregisters the memory and ends. A piece that is all zero, or a hole
//    of the sparse file, is left for the kernel to give as zero.
// Prints {"listening":true} when ready and one JSON line of results when done; exits non-zero on
// any failure, which the caller takes as a failed restore of this kind (it then wakes the guest
// with Firecracker's File restore): 3 when the memory file is not one it may read (not root's own
// one-link regular file: another link is the slot user's doing, not a fault of the helper), 1 for
// anything else.
#if !defined(__x86_64__)
#error "restore-memory is x86-64 only: its seccomp filter names x86-64 system calls"
#endif
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <linux/audit.h>
#include <linux/capability.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <linux/userfaultfd.h>
#include <poll.h>
#include <sched.h>
#include <signal.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

enum { piece = 2u << 20, span = 16u << 20, maxRegions = 16, acceptMs = 30000, goMs = 60000 };

struct region {
  uint64_t base, size, offset, page;
};

static struct region regions[maxRegions];
static int count, uffd, direct;
static uint8_t *buffer;

static double now_ms(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return t.tv_sec * 1e3 + t.tv_nsec / 1e6;
}

static void fail(const char *what) {
  fprintf(stderr, "restore-memory: %s: %s\n", what, strerror(errno));
  exit(1);
}

static void refuse(const char *what) {
  fprintf(stderr, "restore-memory: %s\n", what);
  exit(1);
}

static void refuseImage(const char *what) {
  fprintf(stderr, "restore-memory: %s\n", what);
  exit(3);
}

// The handshake is a JSON array of objects with numeric fields; only these four are read.
static int field(const char *object, const char *name, uint64_t *value) {
  char key[64];
  snprintf(key, sizeof key, "\"%s\":", name);
  const char *at = strstr(object, key);
  if (!at) return -1;
  char *end;
  errno = 0;
  *value = strtoull(at + strlen(key), &end, 10);
  return errno || end == at + strlen(key) ? -1 : 0;
}

static int parse(char *json) {
  int found = 0;
  for (char *object = strchr(json, '{'); object; object = strchr(object + 1, '{')) {
    char *close = strchr(object, '}');
    if (!close || found == maxRegions) return -1;
    *close = 0;
    struct region *r = &regions[found];
    if (field(object, "base_host_virt_addr", &r->base) || field(object, "size", &r->size) ||
        field(object, "offset", &r->offset) || field(object, "page_size", &r->page) ||
        r->page != 4096)
      return -1;
    *close = '}';
    found++;
  }
  return found;
}

// The regions must tile the file: each one starting where the one before ended, the last ending
// at the file's end (a region left out would be filled with zeros; one beyond it, refused).
static int tiles(uint64_t length) {
  uint64_t next = 0;
  for (int done = 0; done < count; done++) {
    int at = -1;
    for (int i = 0; i < count; i++)
      if (regions[i].offset == next && regions[i].size) at = i;
    if (at < 0 || regions[at].size > length - next) return 0;
    next += regions[at].size;
  }
  return next == length;
}

// What the helper may do once it has dropped to the VMM's user: the handshake, the copies, its
// two lines of output, and ending; restart_syscall so that a stop and continue (SIGSTOP and
// SIGCONT, a cgroup freeze) during a poll does not end it. Anything else kills it with SIGSYS
// (and the caller wakes the guest with Firecracker's File restore).
static void confine(void) {
  struct sock_filter filter[] = {
      BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
      BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AUDIT_ARCH_X86_64, 1, 0),
      BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
      BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
#define ALLOW(name) BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_##name, 0, 1), BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW)
      ALLOW(read), ALLOW(write), ALLOW(pread64), ALLOW(lseek), ALLOW(ioctl), ALLOW(poll),
      ALLOW(ppoll), ALLOW(accept4), ALLOW(recvmsg), ALLOW(getsockopt), ALLOW(close),
      ALLOW(clock_gettime), ALLOW(rt_sigreturn), ALLOW(restart_syscall), ALLOW(exit),
      ALLOW(exit_group),
#undef ALLOW
      BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
  };
  struct sock_fprog program = {.len = sizeof filter / sizeof filter[0], .filter = filter};
  if (prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &program) != 0) fail("seccomp");
}

// Reads [from, from + length) of the file past the page cache (the guest's memory is the copy
// that is kept) into the buffer.
static const uint8_t *readFile(uint64_t from, size_t length) {
  for (size_t done = 0; done < length;) {
    ssize_t got = pread(direct, buffer + done, length - done, (off_t)(from + done));
    if (got < 0 && errno == EINTR) continue;
    if (got <= 0) fail("read memory file");
    done += (size_t)got;
  }
  return buffer;
}

// Copies `length` bytes into the region at file offset `from`. The kernel may copy less than
// asked; a page already present (EEXIST) is stepped over and never written. EAGAIN means the
// VMM's memory map is changing under the copy; before the vCPUs run nothing changes it, so it is
// retried after 1 ms, for at most 2 s without progress.
static uint64_t copyIn(const struct region *r, const uint8_t *data, uint64_t from, uint64_t length) {
  uint64_t copied = 0;
  double stalled = 0;
  for (uint64_t at = 0; at < length;) {
    if (stalled && now_ms() - stalled > 2000) refuse("UFFDIO_COPY made no progress for 2 s");
    struct uffdio_copy c = {.dst = r->base + (from + at - r->offset),
                            .src = (uint64_t)(uintptr_t)(data + at),
                            .len = length - at};
    if (ioctl(uffd, UFFDIO_COPY, &c) == 0) return copied + (length - at);
    if (c.copy > 0) {
      at += (uint64_t)c.copy;
      copied += (uint64_t)c.copy;
      stalled = 0;
    } else if (errno == EEXIST) {
      at += r->page;
      stalled = 0;
    } else if (errno == EAGAIN || errno == EINTR) {
      if (!stalled) stalled = now_ms();
      poll(NULL, 0, 1);
    } else {
      fail("UFFDIO_COPY");
    }
  }
  return copied;
}

static int allZero(const uint8_t *data, size_t length) {
  const uint64_t *word = (const uint64_t *)data;
  for (size_t i = 0; i < length / 8; i++)
    if (word[i]) return 0;
  return 1;
}

int main(int argc, char **argv) {
  if (argc != 4) {
    fprintf(stderr, "usage: restore-memory <snap directory> <memory file> <uid>\n");
    return 2;
  }
  double began = now_ms();
  char *end;
  errno = 0;
  unsigned long parsedUid = strtoul(argv[3], &end, 10);
  if (errno || *end || end == argv[3] || parsedUid == 0 || parsedUid > 0x7fffffffUL)
    refuse("<uid> is the slot VMM's user, not root");
  uid_t uid = (uid_t)parsedUid;
  pid_t agent = getppid();

  // 1. The image and the snap directory, as root. The image is root's, a regular file with one
  // link; O_NONBLOCK so that whatever is there cannot hold this open.
  int memory = open(argv[2], O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK);
  if (memory < 0) fail("open memory file");
  struct stat info;
  if (fstat(memory, &info) != 0) fail("stat memory file");
  if (!S_ISREG(info.st_mode) || info.st_nlink != 1 || info.st_uid != 0)
    refuseImage("memory file is not root's own one-link regular file");
  char self[64];
  snprintf(self, sizeof self, "/proc/self/fd/%d", memory);
  direct = open(self, O_RDONLY | O_DIRECT | O_CLOEXEC);
  if (direct < 0) fail("open memory file for direct reads");
  if (posix_memalign((void **)&buffer, 4096, span) != 0) fail("buffer");
  int snap = open(argv[1], O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  if (snap < 0) fail("open snap directory");
  struct stat dir;
  if (fstat(snap, &dir) != 0) fail("stat snap directory");
  if (!S_ISDIR(dir.st_mode) || dir.st_uid != uid) refuse("snap directory is not the VMM user's");
  // No network but its own empty one, and no file but what it holds and that directory.
  if (unshare(CLONE_NEWNET) != 0) fail("leave the host's network");
  if (fchdir(snap) != 0 || chroot(".") != 0 || chdir("/") != 0) fail("confine to the snap directory");
  close(snap);

  // 2. The VMM's user from here on, with nothing more and no way back.
  if (setgroups(0, NULL) != 0 || setgid(uid) != 0 || setuid(uid) != 0) fail("become the VMM's user");
  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) fail("no new privileges");
  struct __user_cap_header_struct capHeader = {.version = _LINUX_CAPABILITY_VERSION_3};
  struct __user_cap_data_struct caps[2];
  if (syscall(SYS_capget, &capHeader, caps) != 0) fail("capget");
  if (caps[0].permitted | caps[1].permitted | caps[0].effective | caps[1].effective)
    refuse("capabilities kept after the drop");
  // A credential change clears the parent-death signal: set it now, and end if the agent is
  // already gone.
  if (prctl(PR_SET_PDEATHSIG, SIGKILL) != 0) fail("parent-death signal");
  if (getppid() != agent) refuse("the agent ended");

  int listener = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (listener < 0) fail("socket");
  struct sockaddr_un address = {.sun_family = AF_UNIX, .sun_path = "/uffd.sock"};
  unlink(address.sun_path);
  mode_t mask = umask(0177);  // born 0600, the VMM user's
  if (bind(listener, (struct sockaddr *)&address, sizeof address) != 0) fail("bind");
  umask(mask);
  if (listen(listener, 1) != 0) fail("listen");
  printf("{\"listening\":true}\n");
  fflush(stdout);
  confine();

  // 3. The handshake, from the slot's VMM only, within acceptMs.
  struct pollfd waiting = {.fd = listener, .events = POLLIN};
  if (poll(&waiting, 1, acceptMs) <= 0) refuse("no VMM within 30 s");
  int peer = accept4(listener, NULL, NULL, SOCK_CLOEXEC);
  if (peer < 0) fail("accept");
  struct ucred credentials;
  socklen_t size = sizeof credentials;
  if (getsockopt(peer, SOL_SOCKET, SO_PEERCRED, &credentials, &size) != 0) fail("peer");
  if (credentials.uid != uid) refuse("peer is not the slot's VMM");
  static char json[1 << 16];
  char control[CMSG_SPACE(sizeof(int))];
  struct iovec vector = {.iov_base = json, .iov_len = sizeof json - 1};
  struct msghdr message = {
      .msg_iov = &vector, .msg_iovlen = 1, .msg_control = control, .msg_controllen = sizeof control};
  ssize_t got = recvmsg(peer, &message, MSG_CMSG_CLOEXEC);
  if (got <= 0) fail("handshake");
  json[got] = 0;
  struct cmsghdr *header = CMSG_FIRSTHDR(&message);
  if (!header || header->cmsg_level != SOL_SOCKET || header->cmsg_type != SCM_RIGHTS ||
      header->cmsg_len != CMSG_LEN(sizeof(int)))
    refuse("no userfaultfd in the handshake");
  memcpy(&uffd, CMSG_DATA(header), sizeof uffd);
  double handshake = now_ms();
  count = parse(json);
  if (count <= 0) refuse("the handshake's regions are not as expected");
  if (!tiles((uint64_t)info.st_size)) refuse("the regions do not tile the memory file");

  // Until "go": each page Firecracker touches while it loads, with its 2 MiB piece.
  int served = 0;
  for (;;) {
    struct pollfd wait[2] = {{.fd = uffd, .events = POLLIN}, {.fd = 0, .events = POLLIN}};
    if (poll(wait, 2, goMs) <= 0) refuse("no go within a minute");
    if (wait[0].revents & POLLIN) {
      struct uffd_msg event;
      ssize_t n = read(uffd, &event, sizeof event);
      if (n == sizeof event && event.event == UFFD_EVENT_PAGEFAULT) {
        uint64_t at = event.arg.pagefault.address;
        for (int i = 0; i < count; i++) {
          const struct region *r = &regions[i];
          if (at < r->base || at - r->base >= r->size) continue;
          uint64_t start = (at - r->base) & ~((uint64_t)piece - 1);
          uint64_t length = r->size - start < piece ? r->size - start : piece;
          copyIn(r, readFile(r->offset + start, length), r->offset + start, length);
          struct uffdio_range range = {.start = r->base + start, .len = length};
          ioctl(uffd, UFFDIO_WAKE, &range);
          served++;
        }
      } else if (n < 0 && errno != EAGAIN && errno != EINTR) {
        fail("read userfaultfd");
      }
    }
    if (wait[1].revents & (POLLIN | POLLHUP)) {
      char word[8] = {0};
      if (read(0, word, sizeof word - 1) <= 0 || strncmp(word, "go", 2) != 0)
        refuse("cancelled before go");
      break;
    }
  }
  double loaded = now_ms();

  // 4. Every non-zero piece of the file that is not in yet, read `span` at a time.
  uint64_t copied = 0, zero = 0;
  for (int i = 0; i < count; i++) {
    const struct region *r = &regions[i];
    uint64_t last = r->offset + r->size;
    for (off_t at = (off_t)r->offset; at < (off_t)last;) {
      off_t data = lseek(memory, at, SEEK_DATA);
      if (data < 0 && errno == ENXIO) break;
      if (data < 0) fail("SEEK_DATA");
      if ((uint64_t)data >= last) break;
      off_t hole = lseek(memory, data, SEEK_HOLE);
      if (hole < 0) fail("SEEK_HOLE");
      uint64_t stop = (uint64_t)hole < last ? (uint64_t)hole : last;
      uint64_t from = r->offset + (((uint64_t)data - r->offset) & ~((uint64_t)piece - 1));
      while (from < stop) {
        uint64_t length = stop - from < span ? stop - from : span;
        const uint8_t *bytes = readFile(from, length);
        for (uint64_t inside = 0; inside < length; inside += piece) {
          uint64_t part = length - inside < piece ? length - inside : piece;
          if (allZero(bytes + inside, part)) zero += part;
          else copied += copyIn(r, bytes + inside, from + inside, part);
        }
        from += length;
      }
      at = (off_t)(from > (uint64_t)hole ? from : (uint64_t)hole);
    }
  }
  // Every non-zero page is in: what is still missing reads as zero, which ordinary memory gives.
  for (int i = 0; i < count; i++) {
    struct uffdio_range range = {.start = regions[i].base, .len = regions[i].size};
    if (ioctl(uffd, UFFDIO_UNREGISTER, &range) != 0) fail("UFFDIO_UNREGISTER");
  }
  double done = now_ms();
  printf("{\"regions\":%d,\"servedDuringLoad\":%d,\"copiedBytes\":%llu,\"zeroBytes\":%llu,"
         "\"handshakeMs\":%.1f,\"loadMs\":%.1f,\"fillMs\":%.1f,\"totalMs\":%.1f}\n",
         count, served, (unsigned long long)copied, (unsigned long long)zero, handshake - began,
         loaded - handshake, done - loaded, done - began);
  fflush(stdout);
  return 0;
}
