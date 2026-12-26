package main

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

func TestWindowsShellKeyIsPrivateAndStable(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "shell")
	var first, second bytes.Buffer
	for _, output := range []*bytes.Buffer{&first, &second} {
		if err := runShellKeygen([]string{"--out", dir}, output); err != nil {
			t.Fatal(err)
		}
	}
	if first.String() != second.String() || !strings.HasPrefix(first.String(), "ssh-ed25519 ") {
		t.Fatal("key changed on restart")
	}
	root, err := openDesktopPrivateRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.close()
	handle, _, err := root.openDesktopNodeAt(root.handle, shellHostKeyName, false)
	if err != nil {
		t.Fatal(err)
	}
	defer closeNode(handle)
	if err := assertDesktopPrivateNode(handle, false); err != nil {
		t.Fatal(err)
	}
}

func TestWindowsShellExec(t *testing.T) {
	var stdout, stderr bytes.Buffer
	process := &trackedShellProcess{}
	start, err := prepareShellCommand(t.TempDir(), `echo "space & text"`, &stdout, &stderr)
	if err != nil {
		t.Fatal(err)
	}
	stdin, err := start(process)
	if err != nil {
		t.Fatal(err)
	}
	defer terminateShellProcessGroup(process)
	stdin.Close()
	if status, signal := process.wait(); status != 0 || signal != "" || !strings.Contains(stdout.String(), "space & text") {
		t.Fatalf("status=%d signal=%q stdout=%q stderr=%q", status, signal, stdout.String(), stderr.String())
	}
}

func TestWindowsShellJobKillsDescendants(t *testing.T) {
	if len(os.Args) > 1 {
		switch os.Args[len(os.Args)-1] {
		case "descendant":
			time.Sleep(time.Minute)
			return
		case "launcher":
			child := exec.Command(os.Args[0], "-test.run=^TestWindowsShellJobKillsDescendants$", "descendant")
			child.Stdout = os.Stdout
			if err := child.Start(); err != nil {
				t.Fatal(err)
			}
			fmt.Println(child.Process.Pid)
			// Remain alive until the test has a handle to the descendant.
			_, _ = os.Stdin.Read(make([]byte, 1))
			os.Exit(7)
		}
	}
	for _, cancel := range []bool{false, true} {
		t.Run(fmt.Sprintf("cancel=%t", cancel), func(t *testing.T) {
			process := &trackedShellProcess{}
			read, write := io.Pipe()
			defer read.Close()
			defer write.Close()
			args := []string{os.Args[0], "-test.run=^TestWindowsShellJobKillsDescendants$", "launcher"}
			stdin, err := startWindowsCommand(process, t.TempDir(), args, write, io.Discard)
			if err != nil {
				t.Fatal(err)
			}
			defer terminateShellProcessGroup(process)
			defer stdin.Close()
			result := make(chan uint32, 1)
			go func() { status, _ := process.wait(); result <- status }()
			pids := make(chan string, 1)
			go func() { var line string; fmt.Fscanln(read, &line); pids <- line }()
			var pid uint64
			select {
			case value := <-pids:
				pid, err = strconv.ParseUint(value, 10, 32)
				if err != nil {
					t.Fatal(err)
				}
			case <-time.After(10 * time.Second):
				t.Fatal("launcher failed to report descendant")
			}
			child, err := windows.OpenProcess(windows.SYNCHRONIZE, false, uint32(pid))
			if err != nil {
				t.Fatal(err)
			}
			defer closeNode(child)
			if cancel {
				terminateShellProcessGroup(process)
			} else {
				stdin.Close()
			}
			select {
			case status := <-result:
				if !cancel && status != 7 {
					t.Fatalf("exit status %d", status)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("descendant kept output open")
			}
			if event, err := windows.WaitForSingleObject(child, 5000); err != nil || event != windows.WAIT_OBJECT_0 {
				t.Fatalf("orphaned descendant %d: %v", pid, err)
			}
		})
	}
}

func TestWindowsShellSharePaths(t *testing.T) {
	for _, invalid := range []string{`C:\`, `C:relative`, `\\server\share`, `C:\one\\two`, `C:\..\two`, `C:\nul.txt`, `C:\x:y`, `C:\bad.`, `C:\trailing\`, "/home/user"} {
		if validShellSharePath(invalid) {
			t.Errorf("accepted %q", invalid)
		}
	}
	root := `C:\Users\Person\Shared`
	if !validShellSharePath(root) || !validShellSharePath("C:/Users/Person/Shared") || shellWirePath(root) != "/C:/Users/Person/Shared" {
		t.Fatal("drive mapping failed")
	}
	server := shellSFTPServer{session: &shellSession{home: `C:\Users\Person`, shares: []*shellShare{{path: shellWirePath(root), mode: "read"}}, emitter: &shellRecordEmitter{}}}
	for _, request := range []string{"/c:/users/person/shared/file", "Shared/file", "~/Shared/file"} {
		_, _, relative, err := server.sharedPath(request, false)
		if err != nil || relative != "file" {
			t.Fatalf("%s: %s %v", request, relative, err)
		}
	}
	for _, request := range []string{"/C:/Users/Person/Shared2", "/D:/Users/Person/Shared", "Shared/../private"} {
		if _, _, _, err := server.sharedPath(request, false); err == nil {
			t.Errorf("shared %s", request)
		}
	}
	if _, _, _, err := server.sharedPath("Shared/file", true); err == nil {
		t.Fatal("allowed read-only mutation")
	}
}

func TestWindowsSFTPHandleRelativeOperations(t *testing.T) {
	dir := t.TempDir()
	root, err := openShellShareRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	share := &shellShare{root: root, mode: "read-write", path: shellWirePath(dir)}
	if err := share.mkdir("folder", shellSFTPAttrs{}); err != nil {
		t.Fatal(err)
	}
	file, err := share.openFile("folder/data", sftpOpenCreate|sftpOpenRead|sftpOpenExcl, true)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	if _, err := file.WriteAt([]byte("test"), 0); err != nil {
		t.Fatal(err)
	}
	if err := share.rename("folder/data", "folder/renamed", false); err != nil {
		t.Fatal(err)
	}
	data := make([]byte, 4)
	if _, err := file.ReadAt(data, 0); err != nil || string(data) != "test" {
		t.Fatalf("retained handle read %q: %v", data, err)
	}
	file.Close()
	if err := share.remove("folder/renamed", false); err != nil {
		t.Fatal(err)
	}
	if err := share.remove("folder", true); err != nil {
		t.Fatal(err)
	}
	for _, invalid := range []string{"../outside", `foo\bar`, "foo:stream", "NUL", "."} {
		if invalidFile, err := share.openFile(invalid, sftpOpenCreate, true); err == nil {
			invalidFile.Close()
			t.Errorf("opened %q", invalid)
		}
	}
}

func TestWindowsSFTPRefusesReparsePoints(t *testing.T) {
	dir, outside := t.TempDir(), t.TempDir()
	link := filepath.Join(dir, "link")
	if err := os.Symlink(outside, link); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	if root, err := openShellShareRoot(link); err == nil {
		root.Close()
		t.Fatal("opened reparse root")
	}
	root, err := openShellShareRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	share := &shellShare{root: root, mode: "read-write"}
	if _, err := share.stat("link", true); err == nil {
		t.Fatal("followed link")
	}
	if file, err := share.openFile("link/data", sftpOpenCreate, true); err == nil {
		file.Close()
		t.Fatal("created file through link")
	}
	if _, err := os.Stat(filepath.Join(outside, "data")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("write escaped share")
	}
}

func TestWindowsSFTPLimits(t *testing.T) {
	var header [4]byte
	binary.BigEndian.PutUint32(header[:], 1024*1024+1)
	server := shellSFTPServer{reader: bytes.NewReader(header[:])}
	if _, _, err := server.readPacket(); err == nil || errors.Is(err, io.EOF) {
		t.Fatalf("oversized packet: %v", err)
	}
	encoder := shellSFTPEncoder{}
	encoder.rawString(make([]byte, 256*1024+1))
	decoder := shellSFTPDecoder{content: encoder.bytes()}
	if _, err := decoder.rawString(maxSFTPDataBytes); err == nil {
		t.Fatal("oversized data accepted")
	}
}

// "All files and commands": a copy reaches each drive a command can, by its name on the wire.
func TestWindowsCommandsLetTransfersReachEveryDrive(t *testing.T) {
	file := filepath.Join(t.TempDir(), "report.txt")
	if err := os.WriteFile(file, []byte("not in a saved folder"), 0600); err != nil {
		t.Fatal(err)
	}
	if shares := shellTransferShares(shellPolicy{}, shellVolumeRoots()); len(shares) != 0 {
		t.Fatalf("without commands: %v", shares)
	}
	session := &shellSession{emitter: &shellRecordEmitter{}, home: filepath.Dir(file)}
	session.shares = openShellShares(shellTransferShares(shellPolicy{Commands: true}, shellVolumeRoots()), session.emitter)
	defer session.closeShares()
	server := shellSFTPServer{session: session}
	_, share, relative, err := server.sharedPath(shellWirePath(file), true)
	if err != nil {
		t.Fatal(err)
	}
	opened, err := share.openFile(relative, sftpOpenRead, false)
	if err != nil {
		t.Fatal(err)
	}
	defer opened.Close()
	if content, err := io.ReadAll(opened); err != nil || string(content) != "not in a saved folder" {
		t.Fatalf("content = %q, %v", content, err)
	}
}
