package main

import (
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"

	"github.com/Microsoft/go-winio"
	"golang.org/x/sys/windows"
)

func dialDesktop(path string) (net.Conn, error) {
	name, ok := strings.CutPrefix(path, `\\.\pipe\`)
	if !ok || name == "" || strings.ContainsAny(name, `\/:`) {
		return nil, errors.New("invalid local Desktop pipe name")
	}
	timeout := dialTimeout
	return winio.DialPipe(path, &timeout)
}

// Node duplicates the accepted named pipe into the verifier's standard
// input. Query the kernel for its client before Desktop reads any bytes.
func verifyPeer(expected string) error {
	return verifyPipeClient(windows.Handle(os.Stdin.Fd()), expected)
}

func verifyPipeClient(pipe windows.Handle, expected string) error {
	if !filepath.IsAbs(expected) {
		return errors.New("expected helper path must be absolute")
	}
	var pid uint32
	if err := windows.GetNamedPipeClientProcessId(pipe, &pid); err != nil {
		return err
	}
	actual, err := userProcessExecutable(pid)
	if err != nil {
		return err
	}
	resolved, err := filepath.EvalSymlinks(expected)
	if err != nil {
		return err
	}
	if !strings.EqualFold(actual, resolved) {
		return fmt.Errorf("unexpected peer executable: %s", actual)
	}
	return nil
}

func verifySocketServer(conn net.Conn) error {
	pipe, ok := conn.(interface{ Fd() uintptr })
	if !ok {
		return errors.New("desktop connection is not a named pipe")
	}
	var pid uint32
	if err := windows.GetNamedPipeServerProcessId(windows.Handle(pipe.Fd()), &pid); err != nil {
		return err
	}
	server, err := userProcessExecutable(pid)
	if err != nil {
		return err
	}
	helper, err := os.Executable()
	if err != nil {
		return err
	}
	helper, err = filepath.EvalSymlinks(helper)
	if err != nil {
		return err
	}
	return serverExecutableAllowed(helper, server)
}

func userProcessExecutable(pid uint32) (string, error) {
	process, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION|windows.SYNCHRONIZE, false, pid)
	if err != nil {
		return "", err
	}
	defer windows.CloseHandle(process)
	var token windows.Token
	if err := windows.OpenProcessToken(process, windows.TOKEN_QUERY, &token); err != nil {
		return "", err
	}
	defer token.Close()
	user, err := token.GetTokenUser()
	if err != nil {
		return "", err
	}
	self, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return "", err
	}
	if !self.User.Sid.Equals(user.User.Sid) {
		return "", errors.New("peer runs as another Windows user")
	}
	buffer := make([]uint16, windows.MAX_LONG_PATH)
	size := uint32(len(buffer))
	if err := windows.QueryFullProcessImageName(process, 0, &buffer[0], &size); err != nil {
		return "", err
	}
	if event, err := windows.WaitForSingleObject(process, 0); err != nil || event != uint32(windows.WAIT_TIMEOUT) {
		return "", errors.New("peer process is no longer running")
	}
	return filepath.EvalSymlinks(windows.UTF16ToString(buffer[:size]))
}

func verifyCaller() error {
	executable, err := userProcessExecutable(uint32(os.Getppid()))
	if err != nil {
		return err
	}
	for _, base := range []string{os.Getenv("ProgramFiles"), os.Getenv("ProgramFiles(x86)"), os.Getenv("LOCALAPPDATA")} {
		if !filepath.IsAbs(base) {
			continue
		}
		for _, browser := range []string{
			`Google\Chrome\Application\chrome.exe`,
			`Google\Chrome Beta\Application\chrome.exe`,
			`Google\Chrome SxS\Application\chrome.exe`,
			`Chromium\Application\chrome.exe`,
			`Chromium\Application\chromium.exe`,
			`Microsoft\Edge\Application\msedge.exe`,
			`BraveSoftware\Brave-Browser\Application\brave.exe`,
		} {
			if strings.EqualFold(executable, filepath.Join(base, browser)) {
				return nil
			}
		}
	}
	return fmt.Errorf("helper was started by %s, not a supported browser", executable)
}
