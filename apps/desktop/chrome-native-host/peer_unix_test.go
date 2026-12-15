//go:build darwin || linux

package main

import (
	"net"
	"os"
	"path/filepath"
	"testing"
)

func TestVerifyUnixPeer(t *testing.T) {
	ln, sockPath := hostTestListener(t)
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

func hostTestListener(t *testing.T) (net.Listener, string) {
	t.Helper()
	dir, err := os.MkdirTemp("/tmp", "os-cn-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	path := filepath.Join(dir, socketFilename)
	ln, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	return ln, path
}
