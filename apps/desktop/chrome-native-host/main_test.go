package main

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

var trusted = hostTrust{
	caller: func() error { return nil },
	server: func(net.Conn) error { return nil },
}

func TestRunHostRelaysOneRequestAndResponse(t *testing.T) {
	dir, err := os.MkdirTemp("/tmp", "os-cn-")
	if err != nil {
		t.Fatalf("mkdtemp: %v", err)
	}
	defer os.RemoveAll(dir)
	sockPath := filepath.Join(dir, "chrome-native.sock")
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	defer ln.Close()

	serverErr := make(chan error, 1)
	go func() {
		conn, err := ln.Accept()
		if err != nil {
			serverErr <- err
			return
		}
		defer conn.Close()
		req, err := readFrame(conn, binary.BigEndian, maxRequestBytes)
		if err != nil {
			serverErr <- err
			return
		}
		var parsed map[string]any
		if err := json.Unmarshal(req, &parsed); err != nil {
			serverErr <- err
			return
		}
		if parsed["type"] != "connect" {
			serverErr <- os.ErrInvalid
			return
		}
		reply := []byte(`{"ok":true,"invitation":"opensteer-browser-source:test","defaultName":"Chrome on Test Mac"}`)
		serverErr <- writeFrame(conn, binary.BigEndian, reply)
	}()

	var stdin bytes.Buffer
	if err := writeFrame(&stdin, binary.NativeEndian, []byte(`{"type":"connect","version":1}`)); err != nil {
		t.Fatalf("encode stdin: %v", err)
	}
	var stdout bytes.Buffer
	err = runHost(
		[]string{"opensteer-chrome-native-host", expectedExtensionOrigin},
		&stdin,
		&stdout,
		func() (string, error) { return sockPath, nil },
		trusted,
	)
	if err != nil {
		t.Fatalf("runHost: %v", err)
	}
	if err := <-serverErr; err != nil {
		t.Fatalf("server: %v", err)
	}
	reply, err := readFrame(&stdout, binary.NativeEndian, maxResponseBytes)
	if err != nil {
		t.Fatalf("decode stdout: %v", err)
	}
	var decoded struct {
		OK          bool   `json:"ok"`
		Invitation  string `json:"invitation"`
		DefaultName string `json:"defaultName"`
	}
	if err := json.Unmarshal(reply, &decoded); err != nil {
		t.Fatalf("unmarshal reply: %v", err)
	}
	if !decoded.OK || decoded.Invitation != "opensteer-browser-source:test" || decoded.DefaultName != "Chrome on Test Mac" {
		t.Fatalf("unexpected reply: %+v", decoded)
	}
}

func TestRunHostReturnsNotRunningWhenSocketAbsent(t *testing.T) {
	var stdin bytes.Buffer
	_ = writeFrame(&stdin, binary.NativeEndian, []byte(`{"type":"connect","version":1}`))
	var stdout bytes.Buffer
	err := runHost(
		[]string{"opensteer-chrome-native-host", expectedExtensionOrigin},
		&stdin,
		&stdout,
		func() (string, error) { return "/tmp/opensteer-missing-chrome-native-test.sock", nil },
		trusted,
	)
	if err != nil {
		t.Fatalf("runHost: %v", err)
	}
	reply, err := readFrame(&stdout, binary.NativeEndian, maxResponseBytes)
	if err != nil {
		t.Fatalf("decode stdout: %v", err)
	}
	var decoded struct {
		OK     bool   `json:"ok"`
		Reason string `json:"reason"`
	}
	if err := json.Unmarshal(reply, &decoded); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if decoded.OK || decoded.Reason != "not-running" {
		t.Fatalf("expected not-running, got %+v", decoded)
	}
}

func TestRunHostRefusesWrongExtensionOrigin(t *testing.T) {
	var stdin bytes.Buffer
	_ = writeFrame(&stdin, binary.NativeEndian, []byte(`{"type":"connect","version":1}`))
	var stdout bytes.Buffer
	err := runHost(
		[]string{"opensteer-chrome-native-host", "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/"},
		&stdin,
		&stdout,
		func() (string, error) { return "/tmp/unused.sock", nil },
		trusted,
	)
	if err == nil {
		t.Fatal("expected error for wrong extension origin")
	}
}

func TestIsPackagedExecutable(t *testing.T) {
	if !isPackagedExecutable("/Applications/Opensteer.app/Contents/Resources/chrome-native-host/opensteer-chrome-native-host") {
		t.Fatal("expected packaged path to match")
	}
	if isPackagedExecutable("/Users/dev/opensteer/apps/desktop/generated-native/darwin-arm64/opensteer-chrome-native-host") {
		t.Fatal("expected dev path not to match packaged")
	}
}

func TestVerifyUnixPeerOnMacOS(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("darwin only")
	}
	dir, err := os.MkdirTemp("/tmp", "os-peer-")
	if err != nil {
		t.Fatalf("mkdtemp: %v", err)
	}
	defer os.RemoveAll(dir)
	sockPath := filepath.Join(dir, "peer.sock")
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	defer ln.Close()

	accepted := make(chan *net.UnixConn, 1)
	go func() {
		conn, err := ln.Accept()
		if err != nil {
			accepted <- nil
			return
		}
		accepted <- conn.(*net.UnixConn)
	}()

	client, err := net.Dial("unix", sockPath)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer client.Close()

	serverConn := <-accepted
	if serverConn == nil {
		t.Fatal("accept failed")
	}
	defer serverConn.Close()

	rawFile, err := serverConn.File()
	if err != nil {
		t.Fatalf("file: %v", err)
	}
	defer rawFile.Close()

	selfExe, err := os.Executable()
	if err != nil {
		t.Fatalf("executable: %v", err)
	}
	if err := verifyUnixPeer(int(rawFile.Fd()), selfExe); err != nil {
		t.Fatalf("expected self peer to verify, got: %v", err)
	}
	if err := verifyUnixPeer(int(rawFile.Fd()), "/bin/sh"); err == nil {
		t.Fatal("expected wrong executable path to be rejected")
	}
}

// A process that starts the installed helper itself is not a browser: the helper relays nothing.
func TestRunHostRefusesACallerThatIsNotABrowser(t *testing.T) {
	var stdin bytes.Buffer
	_ = writeFrame(&stdin, binary.NativeEndian, []byte(`{"type":"connect","version":1}`))
	var stdout bytes.Buffer
	asked := false
	err := runHost(
		[]string{"opensteer-chrome-native-host", expectedExtensionOrigin},
		&stdin,
		&stdout,
		func() (string, error) { asked = true; return "/tmp/unused.sock", nil },
		hostTrust{
			caller: func() error { return errors.New("not a browser") },
			server: func(net.Conn) error { return nil },
		},
	)
	if err == nil || asked || stdout.Len() != 0 {
		t.Fatalf("expected refusal before the socket, got err=%v asked=%v out=%d", err, asked, stdout.Len())
	}
}

// Another process serving the socket path while Opensteer is closed receives nothing, not even
// the request, and Chrome is told Opensteer is unavailable.
func TestRunHostSendsNothingToAnUnprovenSocketServer(t *testing.T) {
	dir, err := os.MkdirTemp("/tmp", "os-cn-")
	if err != nil {
		t.Fatalf("mkdtemp: %v", err)
	}
	defer os.RemoveAll(dir)
	sockPath := filepath.Join(dir, "chrome-native.sock")
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	defer ln.Close()
	received := make(chan int, 1)
	go func() {
		conn, err := ln.Accept()
		if err != nil {
			received <- -1
			return
		}
		defer conn.Close()
		buf := make([]byte, 64)
		n, _ := conn.Read(buf)
		received <- n
	}()
	var stdin bytes.Buffer
	_ = writeFrame(&stdin, binary.NativeEndian, []byte(`{"type":"connect","version":1}`))
	var stdout bytes.Buffer
	err = runHost(
		[]string{"opensteer-chrome-native-host", expectedExtensionOrigin},
		&stdin,
		&stdout,
		func() (string, error) { return sockPath, nil },
		hostTrust{
			caller: func() error { return nil },
			server: func(net.Conn) error { return errors.New("impostor") },
		},
	)
	if err != nil {
		t.Fatalf("runHost: %v", err)
	}
	if n := <-received; n > 0 {
		t.Fatalf("the unproven server received %d bytes", n)
	}
	reply, err := readFrame(&stdout, binary.NativeEndian, maxResponseBytes)
	if err != nil || !bytes.Contains(reply, []byte(`"reason":"unavailable"`)) {
		t.Fatalf("expected unavailable, got %s (%v)", reply, err)
	}
}

func TestServerExecutableAllowed(t *testing.T) {
	helper := "/Applications/Opensteer.app/Contents/Resources/chrome-native-host/opensteer-chrome-native-host"
	if err := serverExecutableAllowed(helper, "/Applications/Opensteer.app/Contents/MacOS/Opensteer"); err != nil {
		t.Fatalf("expected its own app to serve: %v", err)
	}
	for _, server := range []string{
		"/Applications/Other.app/Contents/MacOS/Opensteer",
		"/Applications/Opensteer.app/Contents/Frameworks/Opensteer Helper.app/Contents/MacOS/Opensteer Helper",
		"/Applications/Opensteer.app/Contents/MacOS/",
		"/usr/bin/nc",
		"/Users/me/Opensteer.app/Contents/MacOS/Opensteer",
	} {
		if err := serverExecutableAllowed(helper, server); err == nil {
			t.Fatalf("expected %s to be refused", server)
		}
	}
}

func TestBrowserOf(t *testing.T) {
	chrome, ok := browserOf("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")
	if !ok || chrome.team != "EQHXZ8M8AV" {
		t.Fatalf("expected Chrome with Google's team, got %+v %v", chrome, ok)
	}
	if _, ok := browserOf("/Users/me/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"); !ok {
		t.Fatal("expected Brave")
	}
	for _, path := range []string{
		"/bin/zsh",
		"/usr/local/bin/node",
		"/Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Framework.framework/Helpers/chrome_crashpad_handler",
		"/tmp/Evil.app/Contents/MacOS/Google Chrome",
	} {
		if _, ok := browserOf(path); ok {
			t.Fatalf("expected %s not to be a browser", path)
		}
	}
}

// `go test` is started by the go tool, not a browser: the real check refuses it.
func TestVerifyCallerRefusesThisTest(t *testing.T) {
	if runtime.GOOS != "darwin" && runtime.GOOS != "linux" {
		t.Skip("darwin/linux only")
	}
	if err := verifyCaller(); err == nil {
		t.Fatal("expected a non-browser parent to be refused")
	}
}

func TestLinuxBrowserAllowed(t *testing.T) {
	for _, path := range []string{
		"/opt/google/chrome/chrome",
		"/usr/bin/chromium",
		"/home/runner/.cache/ms-playwright/chromium-1234/chrome-linux64/chrome",
		"/home/runner/.cache/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-linux64/chrome-headless-shell",
	} {
		if !linuxBrowserAllowed(path) {
			t.Fatalf("expected %s to be allowed", path)
		}
	}
	for _, path := range []string{
		"/bin/sh",
		"/usr/bin/node",
		"chrome",
		"/tmp/chrome-wrapper",
	} {
		if linuxBrowserAllowed(path) {
			t.Fatalf("expected %s to be refused", path)
		}
	}
}

// A helper inside an app bundle refuses a socket served by any other executable: here the test
// binary serves it.
func TestVerifySocketServerRefusesAnotherExecutable(t *testing.T) {
	if runtime.GOOS != "darwin" && runtime.GOOS != "linux" {
		t.Skip("darwin/linux only")
	}
	dir, err := os.MkdirTemp("/tmp", "os-srv-")
	if err != nil {
		t.Fatalf("mkdtemp: %v", err)
	}
	defer os.RemoveAll(dir)
	sockPath := filepath.Join(dir, "srv.sock")
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	defer ln.Close()
	go func() {
		conn, err := ln.Accept()
		if err == nil {
			defer conn.Close()
			_, _ = conn.Read(make([]byte, 1))
		}
	}()
	conn, err := net.Dial("unix", sockPath)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.Close()
	// The test binary is not inside an app bundle, so only the owner check applies to it.
	if err := verifySocketServer(conn); err != nil {
		t.Fatalf("expected a development helper to accept its own user's server: %v", err)
	}
	self, _ := os.Executable()
	if err := serverExecutableAllowed("/Applications/Opensteer.app/Contents/Resources/chrome-native-host/opensteer-chrome-native-host", self); err == nil {
		t.Fatal("expected a packaged helper to refuse the test binary as its server")
	}
}
