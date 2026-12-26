package main

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"golang.org/x/sys/windows"
)

// Policies use native drive paths. SSH clients see /C:/Users/... so that
// standard slash-based OpenSSH clients can navigate multiple volumes.
func validShellSharePath(value string) bool {
	slash := filepath.ToSlash(value)
	if len(slash) < 4 || !validWindowsVolumeName(slash[:2]) || slash[2] != '/' {
		return false
	}
	_, _, err := relativeParts(slash[3:], false)
	return err == nil
}

func shellWirePath(value string) string {
	return "/" + filepath.ToSlash(value)
}

func shellComponentEqual(left, right string) bool { return strings.EqualFold(left, right) }

type shellShareRoot struct{ *filesystemRoot }

func openShellShareRoot(value string) (*shellShareRoot, error) {
	root, err := openFilesystemRoot(value, false)
	if err != nil {
		return nil, err
	}
	return &shellShareRoot{root}, nil
}

// The computer's own drives. Mapped network drives and disc drives are left out by
// their kind, since opening one can wait for the network or for a disc.
func shellVolumeRoots() []string {
	present, err := windows.GetLogicalDrives()
	if err != nil {
		return nil
	}
	roots := make([]string, 0, 2)
	for letter := range 26 {
		if present&(1<<letter) == 0 {
			continue
		}
		root := string(rune('A'+letter)) + ":/"
		name, err := windows.UTF16PtrFromString(string(rune('A'+letter)) + `:\`)
		if err != nil {
			continue
		}
		switch windows.GetDriveType(name) {
		case windows.DRIVE_FIXED, windows.DRIVE_REMOVABLE, windows.DRIVE_RAMDISK:
			roots = append(roots, root)
		}
	}
	return roots
}

func (root *shellShareRoot) Close() error { root.close(); return nil }

func shellMissing(err error) bool {
	return errors.Is(err, fs.ErrNotExist) || isWindowsNotFound(err) || errors.Is(err, windows.ERROR_DIRECTORY)
}

func shellDenied(err error) bool {
	code, _ := publicError(err)
	switch code {
	case "symlink-denied", "unsafe-parent", "outside-workspace", "invalid-path", "permission-denied", "cross-device":
		return true
	}
	return errors.Is(err, fs.ErrPermission)
}

func shellErrorFromOS(err error) error {
	if err == nil {
		return nil
	}
	if shellMissing(err) {
		return &shellSFTPError{code: sftpStatusNoSuchFile, message: "No such file or directory."}
	}
	if shellDenied(err) {
		return &shellSFTPError{code: sftpStatusPermissionDenied, message: "Permission denied."}
	}
	return &shellSFTPError{code: sftpStatusFailure, message: shortenShellDetail(err.Error())}
}

func (share *shellShare) parent(relative string) (nodeHandle, string, error) {
	parts, _, err := relativeParts(relative, false)
	if err != nil {
		return windows.InvalidHandle, "", err
	}
	return share.root.openParent(parts, false)
}

// Walk every parent from the pinned share handle. Validate the final handle
// before using it, including before truncation or a metadata change.
func (share *shellShare) open(relative string, access, disposition, options uint32) (*os.File, error) {
	if relative == "." {
		if disposition != windows.FILE_OPEN || options&windows.FILE_NON_DIRECTORY_FILE != 0 || access&windows.DELETE != 0 {
			return nil, &shellSFTPError{code: sftpStatusPermissionDenied, message: "A shared folder root cannot be replaced."}
		}
		file, err := duplicateNodeFile(share.root.handle, relative)
		return file, shellErrorFromOS(err)
	}
	parent, name, err := share.parent(relative)
	if err != nil {
		return nil, shellErrorFromOS(err)
	}
	defer closeNode(parent)
	handle, err := ntOpenAt(parent, name, access|windows.FILE_READ_ATTRIBUTES, disposition,
		options|windows.FILE_OPEN_REPARSE_POINT|windows.FILE_SYNCHRONOUS_IO_NONALERT)
	if err != nil {
		return nil, shellErrorFromOS(err)
	}
	stat, err := statForHandle(handle, false)
	if err == nil {
		err = share.root.assertSameDevice(stat)
	}
	if err != nil {
		closeNode(handle)
		return nil, shellErrorFromOS(err)
	}
	return os.NewFile(uintptr(handle), name), nil
}

func (share *shellShare) openFile(relative string, flags uint32, writable bool) (*os.File, error) {
	var access uint32
	if flags&sftpOpenRead != 0 || !writable {
		access |= windows.GENERIC_READ
	}
	if writable {
		access |= windows.GENERIC_WRITE
	}
	disposition := uint32(windows.FILE_OPEN)
	if flags&sftpOpenCreate != 0 {
		disposition = windows.FILE_OPEN_IF
		if flags&sftpOpenExcl != 0 {
			disposition = windows.FILE_CREATE
		}
	}
	return share.open(relative, access, disposition, windows.FILE_NON_DIRECTORY_FILE)
}

func (share *shellShare) openDir(relative string) (*os.File, error) {
	return share.open(relative, windows.FILE_LIST_DIRECTORY, windows.FILE_OPEN, windows.FILE_DIRECTORY_FILE)
}

func (share *shellShare) stat(relative string, _ bool) (os.FileInfo, error) {
	file, err := share.open(relative, 0, windows.FILE_OPEN, 0)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	info, err := file.Stat()
	return info, shellErrorFromOS(err)
}

func (share *shellShare) realpath(relative string) (string, error) {
	_, err := share.stat(relative, false)
	return relative, err
}

func (share *shellShare) readlink(string) (string, error) {
	return "", &shellSFTPError{code: sftpStatusPermissionDenied, message: "Windows reparse points are not shared."}
}

func (share *shellShare) openForAttrs(relative string, attrs shellSFTPAttrs) (*os.File, error) {
	access := uint32(windows.FILE_WRITE_ATTRIBUTES)
	if attrs.flags&sftpAttrSize != 0 {
		access |= windows.FILE_WRITE_DATA
	}
	return share.open(relative, access, windows.FILE_OPEN, 0)
}

func setShellTimes(file *os.File, value shellSFTPFileStat) error {
	atime := windows.NsecToFiletime(int64(value.Atime) * int64(time.Second))
	mtime := windows.NsecToFiletime(int64(value.Mtime) * int64(time.Second))
	return windows.SetFileTime(windows.Handle(file.Fd()), nil, &atime, &mtime)
}

func shellEntryVisible(info os.FileInfo) bool {
	data, ok := info.Sys().(*syscall.Win32FileAttributeData)
	return ok && data.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT == 0 && validWindowsComponent(info.Name())
}

func (share *shellShare) mkdir(relative string, attrs shellSFTPAttrs) error {
	if _, err := shellDirectoryMode(attrs); err != nil {
		return err
	}
	file, err := share.open(relative, windows.FILE_LIST_DIRECTORY, windows.FILE_CREATE, windows.FILE_DIRECTORY_FILE)
	if err != nil {
		return err
	}
	return shellErrorFromOS(file.Close())
}

func (share *shellShare) remove(relative string, directory bool) error {
	options := uint32(windows.FILE_NON_DIRECTORY_FILE)
	if directory {
		options = windows.FILE_DIRECTORY_FILE
	}
	file, err := share.open(relative, windows.DELETE, windows.FILE_OPEN, options)
	if err != nil {
		return err
	}
	defer file.Close()
	return shellErrorFromOS(markHandleForDeletion(windows.Handle(file.Fd())))
}

func (share *shellShare) rename(oldRelative, newRelative string, overwrite bool) error {
	file, err := share.open(oldRelative, windows.DELETE, windows.FILE_OPEN, 0)
	if err != nil {
		return err
	}
	defer file.Close()
	parent, name, err := share.parent(newRelative)
	if err != nil {
		return shellErrorFromOS(err)
	}
	defer closeNode(parent)
	var flags uint32
	if overwrite {
		stat, err := share.root.statNodeAt(parent, name)
		if err != nil && !isWindowsNotFound(err) {
			return shellErrorFromOS(err)
		}
		if stat.kind == "symlink" {
			return &shellSFTPError{code: sftpStatusPermissionDenied, message: "Windows reparse points are not shared."}
		}
		flags = windows.FILE_RENAME_REPLACE_IF_EXISTS
	}
	return shellErrorFromOS(renameHandleAtFlags(windows.Handle(file.Fd()), parent, name, flags))
}
