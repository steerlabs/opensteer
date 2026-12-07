//go:build darwin

package main

/*
#cgo LDFLAGS: -framework Security -framework CoreFoundation
#include <errno.h>
#include <libproc.h>
#include <signal.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/ucred.h>
#include <sys/un.h>
#include <unistd.h>
#include <CoreFoundation/CoreFoundation.h>
#include <Security/Security.h>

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

static int opensteer_pid_path(pid_t pid, char *path_out, int path_cap) {
	return proc_pidpath(pid, path_out, (uint32_t)path_cap);
}

// Copies the team identifier of a valid code signature into team_out. Returns 1 with a team, 0
// for a valid signature with no team (ad hoc or unsigned), and a negative value when the code
// cannot be found or its signature is not valid. `requirement` (may be NULL) must also hold.
static int opensteer_code_team(SecCodeRef code, const char *requirement, char *team_out, int team_cap) {
	SecRequirementRef req = NULL;
	if (requirement != NULL) {
		CFStringRef text = CFStringCreateWithCString(NULL, requirement, kCFStringEncodingUTF8);
		if (text == NULL) return -10;
		OSStatus made = SecRequirementCreateWithString(text, kSecCSDefaultFlags, &req);
		CFRelease(text);
		if (made != errSecSuccess) return -11;
	}
	OSStatus valid = SecCodeCheckValidity(code, kSecCSDefaultFlags, req);
	if (req != NULL) CFRelease(req);
	if (valid != errSecSuccess) return -12;
	SecStaticCodeRef staticCode = NULL;
	if (SecCodeCopyStaticCode(code, kSecCSDefaultFlags, &staticCode) != errSecSuccess) return -13;
	CFDictionaryRef info = NULL;
	OSStatus copied = SecCodeCopySigningInformation(staticCode, kSecCSSigningInformation, &info);
	CFRelease(staticCode);
	if (copied != errSecSuccess || info == NULL) return -14;
	int result = 0;
	CFStringRef team = CFDictionaryGetValue(info, kSecCodeInfoTeamIdentifier);
	if (team != NULL && CFGetTypeID(team) == CFStringGetTypeID()) {
		result = CFStringGetCString(team, team_out, team_cap, kCFStringEncodingUTF8) ? 1 : -15;
	}
	CFRelease(info);
	return result;
}

static int opensteer_self_team(char *team_out, int team_cap) {
	SecCodeRef code = NULL;
	if (SecCodeCopySelf(kSecCSDefaultFlags, &code) != errSecSuccess) return -1;
	int result = opensteer_code_team(code, NULL, team_out, team_cap);
	CFRelease(code);
	return result;
}

static int opensteer_guest_team(CFStringRef key, CFTypeRef value, const char *requirement, char *team_out, int team_cap) {
	const void *keys[] = { key };
	const void *values[] = { value };
	CFDictionaryRef attributes = CFDictionaryCreate(NULL, keys, values, 1,
		&kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
	if (attributes == NULL) return -1;
	SecCodeRef code = NULL;
	OSStatus found = SecCodeCopyGuestWithAttributes(NULL, attributes, kSecCSDefaultFlags, &code);
	CFRelease(attributes);
	if (found != errSecSuccess || code == NULL) return -2;
	int result = opensteer_code_team(code, requirement, team_out, team_cap);
	CFRelease(code);
	return result;
}

// The team of the process at the other end of a connected Unix socket, found by its audit token
// so a recycled pid cannot stand in for it.
static int opensteer_socket_peer_team(int fd, char *team_out, int team_cap) {
	audit_token_t token;
	socklen_t token_len = sizeof(token);
	if (getsockopt(fd, SOL_LOCAL, LOCAL_PEERTOKEN, &token, &token_len) != 0) return -20;
	CFDataRef data = CFDataCreate(NULL, (const UInt8 *)&token, sizeof(token));
	if (data == NULL) return -21;
	int result = opensteer_guest_team(kSecGuestAttributeAudit, data, NULL, team_out, team_cap);
	CFRelease(data);
	return result;
}

static int opensteer_pid_team(pid_t pid, const char *requirement, char *team_out, int team_cap) {
	int value = pid;
	CFNumberRef number = CFNumberCreate(NULL, kCFNumberIntType, &value);
	if (number == NULL) return -30;
	int result = opensteer_guest_team(kSecGuestAttributePid, number, requirement, team_out, team_cap);
	CFRelease(number);
	return result;
}
*/
import "C"

import (
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"unsafe"
)

const teamCapacity = 64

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
// checking it runs as this macOS user.
func socketPeerExecutable(fd int) (string, error) {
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
		return "", fmt.Errorf("peer inspection failed (code %d)", int(n))
	}
	if int(uid) != os.Geteuid() {
		return "", fmt.Errorf("peer uid %d does not match %d", int(uid), os.Geteuid())
	}
	resolved, err := filepath.EvalSymlinks(string(buf[:int(n)]))
	if err != nil {
		return "", fmt.Errorf("resolve peer path: %w", err)
	}
	return resolved, nil
}

func cTeam(buf []byte) string {
	return C.GoString((*C.char)(unsafe.Pointer(&buf[0])))
}

// selfTeam is this helper's signing team, or "" when it is not signed by a team (development).
func selfTeam() (string, error) {
	buf := make([]byte, teamCapacity)
	switch n := C.opensteer_self_team((*C.char)(unsafe.Pointer(&buf[0])), C.int(len(buf))); {
	case n == 1:
		return cTeam(buf), nil
	case n == 0:
		return "", nil
	default:
		return "", fmt.Errorf("own code signature unreadable (code %d)", int(n))
	}
}

// verifySocketServer checks the process serving the desktop socket before anything is sent to
// it: this macOS user, the main executable of the Opensteer app this helper ships in, and, when
// this helper is signed by a team, a valid signature by that same team. Fails closed.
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
	ownTeam, err := selfTeam()
	if err != nil {
		return err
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
			return
		}
		if ownTeam == "" {
			return
		}
		buf := make([]byte, teamCapacity)
		n := C.opensteer_socket_peer_team(C.int(fd), (*C.char)(unsafe.Pointer(&buf[0])), C.int(len(buf)))
		if n != 1 || cTeam(buf) != ownTeam {
			checkErr = fmt.Errorf("desktop socket server is not signed by this helper's team (code %d)", int(n))
		}
	}); controlErr != nil {
		return controlErr
	}
	return checkErr
}

// verifyCaller checks that the process that started this helper is a Chromium-family browser:
// its executable is the main executable of a browser bundle Opensteer registers for, signed with
// a Developer ID (and, for browsers whose team is pinned, by that team) when this helper is
// team-signed, and with any valid signature otherwise. Fails closed.
func verifyCaller() error {
	parent := os.Getppid()
	if parent <= 1 {
		return errors.New("helper was not started by a browser")
	}
	buf := make([]byte, C.PROC_PIDPATHINFO_MAXSIZE)
	n := C.opensteer_pid_path(C.pid_t(parent), (*C.char)(unsafe.Pointer(&buf[0])), C.int(len(buf)))
	if n <= 0 {
		return fmt.Errorf("parent inspection failed (code %d)", int(n))
	}
	path, err := filepath.EvalSymlinks(string(buf[:int(n)]))
	if err != nil {
		return fmt.Errorf("resolve parent path: %w", err)
	}
	browser, ok := browserOf(path)
	if !ok {
		return fmt.Errorf("helper was started by %s, not a supported browser", path)
	}
	ownTeam, err := selfTeam()
	if err != nil {
		return err
	}
	// A helper signed by a team holds its browser to Apple's anchor and the browser's own team.
	// A development helper, like its socket check, holds only a valid signature, so a test
	// browser that Playwright re-signs ad hoc can launch it.
	var requirement *C.char
	if ownTeam != "" {
		requirement = C.CString(browser.requirement())
		defer C.free(unsafe.Pointer(requirement))
	}
	team := make([]byte, teamCapacity)
	if code := C.opensteer_pid_team(C.pid_t(parent), requirement, (*C.char)(unsafe.Pointer(&team[0])), C.int(len(team))); code < 0 {
		return fmt.Errorf("%s is not signed as %s (code %d)", path, browser.bundle, int(code))
	}
	return nil
}
