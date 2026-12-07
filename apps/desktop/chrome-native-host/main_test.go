package main

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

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
