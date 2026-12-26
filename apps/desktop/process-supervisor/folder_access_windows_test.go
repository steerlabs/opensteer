//go:build windows

package main

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/sys/windows"
)

func folderAccessAnswerFor(t *testing.T, paths ...string) folderAccessAnswer {
	t.Helper()
	var stdout, stderr bytes.Buffer
	if code := run(append([]string{folderAccessCommand}, paths...), nil, &stdout, &stderr); code != 0 {
		t.Fatalf("folder-access exited with %d: %s", code, stderr.String())
	}
	var answer folderAccessAnswer
	if err := json.Unmarshal(stdout.Bytes(), &answer); err != nil {
		t.Fatal(err)
	}
	if len(answer.Folders) != len(paths) {
		t.Fatalf("%d answers for %d paths", len(answer.Folders), len(paths))
	}
	return answer
}

func TestFolderAccessTellsTheOwnerAndTheAccessList(t *testing.T) {
	folder := t.TempDir()
	list := "D:PAI(A;OICI;FA;;;SY)(A;OICI;0x1200a9;;;BU)"
	setAccessList(t, folder, list)
	missing := filepath.Join(folder, "missing")
	answer := folderAccessAnswerFor(t, os.Getenv("SystemRoot"), folder, missing)
	if sddl := answer.Folders[0].SDDL; !strings.HasPrefix(sddl, "O:S-1-5-80-") {
		t.Fatalf("the Windows directory is not the installer's: %s", sddl)
	}
	if sddl := answer.Folders[1].SDDL; !strings.HasPrefix(sddl, "O:") || !strings.HasSuffix(sddl, list) {
		t.Fatalf("unexpected answer: %s", sddl)
	}
	if answer.Folders[2] != (folderAccess{Error: uint32(windows.ERROR_FILE_NOT_FOUND)}) {
		t.Fatalf("unexpected answer for a missing folder: %#v", answer.Folders[2])
	}
}

func TestFolderAccessAnswersForALinkAndNotForWhatItLeadsTo(t *testing.T) {
	directory := t.TempDir()
	made, linked := filepath.Join(directory, "made"), filepath.Join(directory, "linked")
	if err := os.Mkdir(made, 0o700); err != nil {
		t.Fatal(err)
	}
	// Any login may make a junction, so that is what a stranger would put there.
	if output, err := exec.Command("cmd.exe", "/c", "mklink", "/J", linked, made).CombinedOutput(); err != nil {
		t.Fatalf("mklink: %v: %s", err, output)
	}
	list := "D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BU)"
	setAccessList(t, made, list)
	answer := folderAccessAnswerFor(t, made, linked)
	if !strings.HasSuffix(answer.Folders[0].SDDL, list) {
		t.Fatalf("unexpected answer: %s", answer.Folders[0].SDDL)
	}
	if sddl := answer.Folders[1].SDDL; sddl == "" || strings.HasSuffix(sddl, list) {
		t.Fatalf("the link was followed: %#v", answer.Folders[1])
	}
}

func TestProgramDataIsNotTheWordOfTheEnvironment(t *testing.T) {
	expected := folderAccessAnswerFor(t).ProgramData
	if !strings.EqualFold(expected, os.Getenv("ProgramData")) {
		t.Fatalf("ProgramData is %s here, not %s", os.Getenv("ProgramData"), expected)
	}
	for _, name := range []string{"SystemDrive", "SystemRoot", "windir", "ProgramData", "ALLUSERSPROFILE"} {
		t.Setenv(name, `Q:\mine`)
	}
	if answer := folderAccessAnswerFor(t).ProgramData; answer != expected {
		t.Fatalf("the environment changed ProgramData to %s", answer)
	}
}

func setAccessList(t *testing.T, path string, list string) {
	t.Helper()
	descriptor, err := windows.SecurityDescriptorFromString(list)
	if err != nil {
		t.Fatal(err)
	}
	dacl, _, err := descriptor.DACL()
	if err != nil {
		t.Fatal(err)
	}
	if err := windows.SetNamedSecurityInfo(
		path, windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION,
		nil, nil, dacl, nil,
	); err != nil {
		t.Fatal(err)
	}
}
