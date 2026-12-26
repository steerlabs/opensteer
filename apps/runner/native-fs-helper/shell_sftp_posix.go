//go:build linux || darwin

package main

import (
	"errors"
	"io/fs"
	"os"
	"path"
	"strings"
	"time"

	"golang.org/x/sys/unix"
)

type shellShareRoot = os.Root

func openShellShareRoot(value string) (*shellShareRoot, error) { return os.OpenRoot(value) }

func shellVolumeRoots() []string { return []string{"/"} }

func shellMissing(err error) bool {
	return errors.Is(err, fs.ErrNotExist) || errors.Is(err, unix.ENOTDIR)
}

func shellDenied(err error) bool {
	return errors.Is(err, fs.ErrPermission) || errors.Is(err, unix.EACCES) || errors.Is(err, unix.EPERM)
}

func (share *shellShare) openFile(relative string, flags uint32, writable bool) (*os.File, error) {
	resolved, err := resolveShellSharePath(share, relative, true, flags&sftpOpenCreate != 0)
	if err != nil {
		return nil, err
	}
	openFlags := unix.O_NONBLOCK | unix.O_NOFOLLOW
	switch {
	case flags&sftpOpenRead != 0 && writable:
		openFlags |= os.O_RDWR
	case writable:
		openFlags |= os.O_WRONLY
	default:
		openFlags |= os.O_RDONLY
	}
	if flags&sftpOpenCreate != 0 {
		openFlags |= os.O_CREATE
	}
	if flags&sftpOpenExcl != 0 {
		openFlags |= os.O_EXCL
	}
	file, openErr := share.root.OpenFile(resolved, openFlags, 0600)
	if openErr != nil {
		return nil, shellErrorFromOS(openErr)
	}
	return file, nil
}

func (share *shellShare) stat(relative string, follow bool) (os.FileInfo, error) {
	resolved, err := resolveShellSharePath(share, relative, follow, false)
	if err != nil {
		return nil, err
	}
	var info os.FileInfo
	if follow {
		info, err = share.root.Stat(resolved)
	} else {
		info, err = share.root.Lstat(resolved)
	}
	if err != nil {
		return nil, shellErrorFromOS(err)
	}
	return info, nil
}

func (share *shellShare) openForAttrs(relative string, attrs shellSFTPAttrs) (*os.File, error) {
	resolved, err := resolveShellSharePath(share, relative, true, false)
	if err != nil {
		return nil, err
	}
	openFlags := unix.O_RDONLY | unix.O_NONBLOCK | unix.O_NOFOLLOW
	if attrs.flags&sftpAttrSize != 0 {
		openFlags = unix.O_RDWR | unix.O_NONBLOCK | unix.O_NOFOLLOW
	}
	file, err := share.root.OpenFile(resolved, openFlags, 0)
	if err != nil && attrs.flags&sftpAttrSize != 0 && errors.Is(err, unix.EISDIR) {
		file, err = share.root.OpenFile(resolved, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NONBLOCK|unix.O_NOFOLLOW, 0)
	}
	if err != nil {
		return nil, shellErrorFromOS(err)
	}
	return file, nil
}

func setShellTimes(file *os.File, value shellSFTPFileStat) error {
	times := []unix.Timeval{unix.NsecToTimeval(int64(value.Atime) * int64(time.Second)), unix.NsecToTimeval(int64(value.Mtime) * int64(time.Second))}
	return unix.Futimes(int(file.Fd()), times)
}

func (share *shellShare) openDir(relative string) (*os.File, error) {
	resolved, resolveErr := resolveShellSharePath(share, relative, true, false)
	if resolveErr != nil {
		return nil, resolveErr
	}
	file, openErr := share.root.OpenFile(resolved, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NONBLOCK|unix.O_NOFOLLOW, 0)
	if openErr != nil {
		return nil, shellErrorFromOS(openErr)
	}
	return file, nil
}

func shellEntryVisible(os.FileInfo) bool { return true }

func (share *shellShare) mkdir(relative string, attrs shellSFTPAttrs) error {
	resolved, err := resolveShellSharePath(share, relative, false, true)
	if err != nil {
		return err
	}
	mode, err := shellDirectoryMode(attrs)
	if err != nil {
		return err
	}
	return shellErrorFromOS(share.root.Mkdir(resolved, mode))
}

func (share *shellShare) remove(relative string, directory bool) error {
	resolved, err := resolveShellSharePath(share, relative, false, false)
	if err != nil {
		return err
	}
	info, err := share.root.Lstat(resolved)
	if err != nil {
		return shellErrorFromOS(err)
	}
	if directory != info.IsDir() {
		return &shellSFTPError{code: sftpStatusFailure, message: "SFTP remove type does not match the path."}
	}
	if err := share.root.Remove(resolved); err != nil {
		return shellErrorFromOS(err)
	}
	return nil
}

func (oldShare *shellShare) rename(oldRelative, newRelative string, overwrite bool) error {
	oldResolved, err := resolveShellSharePath(oldShare, oldRelative, false, false)
	if err != nil {
		return err
	}
	newResolved, err := resolveShellSharePath(oldShare, newRelative, false, true)
	if err != nil {
		return err
	}
	if !overwrite {
		if _, statErr := oldShare.root.Lstat(newResolved); statErr == nil {
			return &shellSFTPError{code: sftpStatusFailure, message: "Rename target already exists."}
		} else if !errors.Is(statErr, fs.ErrNotExist) {
			return shellErrorFromOS(statErr)
		}
	}
	if err := oldShare.root.Rename(oldResolved, newResolved); err != nil {
		return shellErrorFromOS(err)
	}
	return nil
}

func (share *shellShare) realpath(relative string) (string, error) {
	return resolveShellSharePath(share, relative, true, false)
}

func (share *shellShare) readlink(relative string) (string, error) {
	resolved, err := resolveShellSharePath(share, relative, false, false)
	if err != nil {
		return "", err
	}
	target, err := share.root.Readlink(resolved)
	if err != nil {
		return "", shellErrorFromOS(err)
	}
	if share.path != "/" && (path.IsAbs(target) || escapesShellRoot(path.Join(path.Dir(resolved), target))) {
		return "", &shellSFTPError{code: sftpStatusPermissionDenied, message: "Absolute or escaping symbolic links are not shared."}
	}
	return target, nil
}

func resolveShellSharePath(share *shellShare, relative string, followFinal, allowMissingFinal bool) (string, error) {
	cleaned := path.Clean(relative)
	if escapesShellRoot(cleaned) || path.IsAbs(cleaned) {
		return "", &shellSFTPError{code: sftpStatusPermissionDenied, message: "Path escapes its shared folder."}
	}
	// One step at a time, as the system goes: ".." after a link is the parent of where the link leads.
	components := strings.Split(cleaned, "/")
	resolved := make([]string, 0, len(components))
	for links := 0; len(components) > 0; {
		component := components[0]
		components = components[1:]
		if component == "" || component == "." {
			continue
		}
		if component == ".." {
			if len(resolved) > 0 {
				resolved = resolved[:len(resolved)-1]
			} else if share.path != "/" {
				return "", &shellSFTPError{code: sftpStatusPermissionDenied, message: "Symbolic link escapes its shared folder."}
			}
			continue
		}
		candidate := path.Join(append(resolved, component)...)
		info, err := share.root.Lstat(candidate)
		if err != nil {
			if allowMissingFinal && len(components) == 0 && errors.Is(err, fs.ErrNotExist) {
				return candidate, nil
			}
			return "", shellErrorFromOS(err)
		}
		isFinal := len(components) == 0
		if info.Mode()&os.ModeSymlink != 0 && (followFinal || !isFinal) {
			links++
			if links > 40 {
				return "", &shellSFTPError{code: sftpStatusFailure, message: "Too many symbolic links."}
			}
			target, err := share.root.Readlink(candidate)
			if err != nil {
				return "", shellErrorFromOS(err)
			}
			if path.IsAbs(target) {
				// Only where the whole volume is shared does every absolute path lie in it.
				if share.path != "/" {
					return "", &shellSFTPError{code: sftpStatusPermissionDenied, message: "Absolute symbolic links are not shared."}
				}
				resolved = resolved[:0]
			}
			components = append(strings.Split(target, "/"), components...)
			continue
		}
		if !isFinal && !info.IsDir() {
			return "", shellErrorFromOS(unix.ENOTDIR)
		}
		resolved = append(resolved, component)
	}
	return path.Clean(path.Join(resolved...)), nil
}

func escapesShellRoot(value string) bool {
	cleaned := path.Clean(value)
	return cleaned == ".." || strings.HasPrefix(cleaned, "../")
}

func shellErrorFromOS(err error) error {
	if err == nil {
		return nil
	}
	if shellMissing(err) {
		return &shellSFTPError{code: sftpStatusNoSuchFile, message: "No such file or directory."}
	}
	if shellDenied(err) || errors.Is(err, unix.EXDEV) || errors.Is(err, unix.ELOOP) {
		return &shellSFTPError{code: sftpStatusPermissionDenied, message: "Permission denied."}
	}
	return &shellSFTPError{code: sftpStatusFailure, message: shortenShellDetail(err.Error())}
}
