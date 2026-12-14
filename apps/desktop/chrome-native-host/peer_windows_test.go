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
