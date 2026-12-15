package main

import (
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/Microsoft/go-winio"
	"golang.org/x/sys/windows"
)

func hostTestListener(t *testing.T) (net.Listener, string) {
	t.Helper()
	name := desktopPipeName(t.TempDir())
	listener, err := winio.ListenPipe(name, nil)
	if err != nil {
		t.Fatal(err)
	}
	return listener, name
}

func TestWindowsPipeIdentity(t *testing.T) {
	listener, name := hostTestListener(t)
	defer listener.Close()
	accepted := make(chan net.Conn, 1)
	go func() { conn, _ := listener.Accept(); accepted <- conn }()
	client, err := dialDesktop(name)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	var server net.Conn
	select {
	case server = <-accepted:
		if server == nil {
			t.Fatal("accept failed")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for named pipe")
	}
	defer server.Close()
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	pipe := windows.Handle(server.(interface{ Fd() uintptr }).Fd())
	if err := verifyPipeClient(pipe, self); err != nil {
		t.Fatal(err)
	}
	if verifyPipeClient(pipe, filepath.Join(os.Getenv("SystemRoot"), "System32", "cmd.exe")) == nil {
		t.Fatal("accepted wrong client executable")
	}
	if verifySocketServer(client) == nil {
		t.Fatal("test executable is not Desktop")
	}
	if _, err := dialDesktop(`\\remote\pipe\unexpected`); err == nil {
		t.Fatal("accepted remote pipe")
	}
}

func TestWindowsCallerTrustIgnoresEnvAndChecksAuthenticode(t *testing.T) {
	// Spoofing ProgramFiles / ProgramFiles(x86) / LOCALAPPDATA must never allow a fake browser.
	spoofRoot := t.TempDir()
	fakeChrome := filepath.Join(spoofRoot, `Google\Chrome\Application\chrome.exe`)
	if err := os.MkdirAll(filepath.Dir(fakeChrome), 0o700); err != nil {
		t.Fatal(err)
	}
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(self)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(fakeChrome, raw, 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("ProgramFiles", spoofRoot)
	t.Setenv("ProgramFiles(x86)", spoofRoot)
	t.Setenv("LOCALAPPDATA", spoofRoot)

	if err := verifyCallerExecutable(fakeChrome); err == nil {
		t.Fatal("accepted fake browser via spoofed environment variables")
	}
	if err := verifyAuthenticodePublisher(fakeChrome, []string{"Google LLC"}); err == nil {
		t.Fatal("accepted unsigned test executable as Google LLC")
	}

	// On machines with Chrome or Edge installed in a real Known Folder (such as Windows CI
	// runners), verify positive Authenticode + publisher match and negative publisher rejection.
	for _, base := range windowsBrowserRoots() {
		for _, spec := range windowsBrowserSpecs {
			candidate := filepath.Join(base, spec.relPath)
			if _, err := os.Stat(candidate); err != nil {
				continue
			}
			if err := verifyCallerExecutable(candidate); err != nil {
				t.Fatalf("expected installed browser %s to pass verification: %v", candidate, err)
			}
			if err := verifyAuthenticodePublisher(candidate, []string{"Example Impostor LLC"}); err == nil {
				t.Fatalf("accepted installed browser %s for wrong publisher", candidate)
			}
			return
		}
	}
}
