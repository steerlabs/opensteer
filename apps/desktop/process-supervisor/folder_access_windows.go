//go:build windows

package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"path/filepath"
	"strings"
	"syscall"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

// What `folder-access <path>...` prints: who can change each path, and where Windows keeps
// ProgramData, so that one start of this program tells all there is to know of the System folder
// (packages/shared/src/systemFolderTrust.ts, which judges it).
type folderAccessAnswer struct {
	ProgramData string         `json:"programData"`
	Folders     []folderAccess `json:"folders"`
}

type folderAccess struct {
	// The owner and the access list.
	SDDL string `json:"sddl,omitempty"`
	// Why Windows doesn't tell them, as its own error code.
	Error uint32 `json:"error,omitempty"`
}

func printFolderAccess(paths []string, stdout io.Writer, stderr io.Writer) int {
	programData, err := programDataDirectory()
	if err != nil {
		fmt.Fprintf(stderr, "opensteer-process-supervisor: ProgramData is unknown: %v\n", err)
		return 1
	}
	answer := folderAccessAnswer{ProgramData: programData, Folders: make([]folderAccess, len(paths))}
	for index, path := range paths {
		answer.Folders[index] = folderAccessOf(path)
	}
	if err := json.NewEncoder(stdout).Encode(answer); err != nil {
		return 1
	}
	return 0
}

// programDataDirectory reads what the known-folder API reads, without asking that: it puts the
// caller's own SystemDrive into the answer, and whoever starts Opensteer chooses its environment.
func programDataDirectory() (string, error) {
	key, err := registry.OpenKey(
		registry.LOCAL_MACHINE,
		`SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList`,
		registry.QUERY_VALUE|registry.WOW64_64KEY,
	)
	if err != nil {
		return "", err
	}
	defer key.Close()
	named, _, err := key.GetStringValue("ProgramData")
	if err != nil {
		return "", err
	}
	system, err := windows.GetSystemWindowsDirectory()
	if err != nil {
		return "", err
	}
	const drive = "%SystemDrive%"
	if len(named) >= len(drive) && strings.EqualFold(named[:len(drive)], drive) {
		named = filepath.VolumeName(system) + named[len(drive):]
	}
	if !filepath.IsAbs(named) || strings.Contains(named, "%") {
		return "", fmt.Errorf("%q is not a directory", named)
	}
	return filepath.Clean(named), nil
}

// folderAccessOf answers for the path itself: a link at its end is not followed.
func folderAccessOf(path string) folderAccess {
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return folderAccess{Error: uint32(windows.ERROR_INVALID_NAME)}
	}
	handle, err := windows.CreateFile(
		name,
		windows.READ_CONTROL,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT,
		0,
	)
	if err != nil {
		return folderAccess{Error: windowsErrorCode(err)}
	}
	defer windows.CloseHandle(handle)
	descriptor, err := windows.GetSecurityInfo(
		handle,
		windows.SE_FILE_OBJECT,
		windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION,
	)
	if err != nil {
		return folderAccess{Error: windowsErrorCode(err)}
	}
	if sddl := descriptor.String(); sddl != "" {
		return folderAccess{SDDL: sddl}
	}
	return folderAccess{Error: uint32(windows.ERROR_INVALID_SECURITY_DESCR)}
}

func windowsErrorCode(err error) uint32 {
	var code syscall.Errno
	if errors.As(err, &code) && code != 0 {
		return uint32(code)
	}
	return uint32(windows.ERROR_GEN_FAILURE)
}
