//go:build darwin

package main

/*
#include <errno.h>
#include <libproc.h>
#include <signal.h>
#include <sys/socket.h>
#include <sys/ucred.h>
#include <sys/un.h>
#include <unistd.h>

static int opensteer_peer_info(int fd, uid_t *uid_out, pid_t *pid_out, char *path_out, int path_cap) {
	struct xucred cred;
	socklen_t cred_len = sizeof(cred);
	if (getsockopt(fd, SOL_LOCAL, LOCAL_PEERCRED, &cred, &cred_len) != 0) {
		return -1;
	}
	if (cred.cr_version != XUCRED_VERSION) {
		errno = EINVAL;
		return -2;
	}
	pid_t pid = 0;
	socklen_t pid_len = sizeof(pid);
	if (getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, &pid, &pid_len) != 0 || pid <= 0) {
		return -3;
	}
	int path_len = proc_pidpath(pid, path_out, (uint32_t)path_cap);
	if (path_len <= 0) {
		return -4;
	}
	if (kill(pid, 0) != 0) {
		return -5;
	}
	*uid_out = cred.cr_uid;
	*pid_out = pid;
	return path_len;
}
*/
import "C"

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"unsafe"
)

func verifyUnixPeer(fd int, expectedPath string) error {
	if expectedPath == "" || !filepath.IsAbs(expectedPath) {
		return errors.New("expected helper path must be absolute")
	}
	resolvedExpected, err := filepath.EvalSymlinks(expectedPath)
	if err != nil {
		return fmt.Errorf("resolve expected path: %w", err)
	}
	var uid C.uid_t
	var pid C.pid_t
	buf := make([]byte, C.PROC_PIDPATHINFO_MAXSIZE)
	n := C.opensteer_peer_info(
		C.int(fd),
		&uid,
		&pid,
		(*C.char)(unsafe.Pointer(&buf[0])),
		C.int(len(buf)),
	)
	if n <= 0 {
		return fmt.Errorf("peer inspection failed (code %d)", int(n))
	}
	if int(uid) != os.Geteuid() {
		return fmt.Errorf("peer uid %d does not match %d", int(uid), os.Geteuid())
	}
	peerPath := string(buf[:int(n)])
	resolvedPeer, err := filepath.EvalSymlinks(peerPath)
	if err != nil {
		return fmt.Errorf("resolve peer path: %w", err)
	}
	if resolvedPeer != resolvedExpected {
		return fmt.Errorf("unexpected peer executable: %s", resolvedPeer)
	}
	return nil
}
