//go:build linux

package main

import (
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"syscall"
)

func verifyUnixPeer(fd int, expectedPath string) error {
	if expectedPath == "" || !filepath.IsAbs(expectedPath) {
		return errors.New("expected helper path must be absolute")
	}
	resolvedExpected, err := filepath.EvalSymlinks(expectedPath)
	if err != nil {
		return fmt.Errorf("resolve expected path: %w", err)
	}
	resolvedPeer, err := socketPeerExecutable(fd)
	if err != nil {
		return err
	}
	if resolvedPeer != resolvedExpected {
		return fmt.Errorf("unexpected peer executable: %s", resolvedPeer)
	}
	return nil
}

// socketPeerExecutable is the resolved executable of the process at the other end of fd, after
// checking via SO_PEERCRED that it runs as this user.
func socketPeerExecutable(fd int) (string, error) {
	cred, err := syscall.GetsockoptUcred(fd, syscall.SOL_SOCKET, syscall.SO_PEERCRED)
	if err != nil {
		return "", fmt.Errorf("peer credentials unavailable: %w", err)
	}
	if cred.Pid <= 0 {
		return "", fmt.Errorf("invalid peer pid %d", cred.Pid)
	}
	if int(cred.Uid) != os.Geteuid() {
		return "", fmt.Errorf("peer uid %d does not match %d", cred.Uid, os.Geteuid())
	}
	exe, err := os.Readlink(fmt.Sprintf("/proc/%d/exe", cred.Pid))
	if err != nil {
		return "", fmt.Errorf("peer executable unavailable: %w", err)
	}
	if err := syscall.Kill(int(cred.Pid), 0); err != nil {
		return "", fmt.Errorf("peer process no longer alive: %w", err)
	}
	resolved, err := filepath.EvalSymlinks(exe)
	if err != nil {
		return "", fmt.Errorf("resolve peer path: %w", err)
	}
	return resolved, nil
}

// verifySocketServer checks via SO_PEERCRED that the desktop socket is served by this user and,
// when packaged, by this helper's own app executable. Fails closed.
func verifySocketServer(conn net.Conn) error {
	unix, ok := conn.(*net.UnixConn)
	if !ok {
		return errors.New("desktop socket is not a Unix socket")
	}
	raw, err := unix.SyscallConn()
	if err != nil {
		return err
	}
	own, err := os.Executable()
	if err != nil {
		return fmt.Errorf("own executable: %w", err)
	}
	if resolved, resolveErr := filepath.EvalSymlinks(own); resolveErr == nil {
		own = resolved
	}
	var checkErr error
	if controlErr := raw.Control(func(fd uintptr) {
		peer, peerErr := socketPeerExecutable(int(fd))
		if peerErr != nil {
			checkErr = peerErr
			return
		}
		if err := serverExecutableAllowed(own, peer); err != nil {
			checkErr = err
		}
	}); controlErr != nil {
		return controlErr
	}
	return checkErr
}

// verifyCaller checks that the parent process that started this helper is a supported
// Chromium-family browser executable. Fails closed.
func verifyCaller() error {
	parent := os.Getppid()
	if parent <= 1 {
		return errors.New("helper was not started by a browser")
	}
	exe, err := os.Readlink(fmt.Sprintf("/proc/%d/exe", parent))
	if err != nil {
		return fmt.Errorf("parent inspection failed: %w", err)
	}
	path, err := filepath.EvalSymlinks(exe)
	if err != nil {
		return fmt.Errorf("resolve parent path: %w", err)
	}
	if !linuxBrowserAllowed(path) {
		return fmt.Errorf("helper was started by %s, not a supported browser", path)
	}
	return nil
}
