//go:build darwin || linux

package main

import (
	"errors"
	"io"
	"io/fs"
	"os"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"

	"golang.org/x/sys/unix"
)

const maxPlainBytes = 128 << 20

var errPlainLimit = errors.New("size")
var errUnstable = errors.New("changed")

// A rename of any ancestor cannot redirect the copy.
func pinReplySource(home *filesystemRoot, path string) (*os.File, error) {
	parts, _, err := relativeParts(path, false)
	if err != nil {
		return nil, err
	}
	fd, _, err := home.openParent(append(parts, "."), false)
	if err != nil {
		return nil, err
	}
	return os.NewFile(uintptr(fd), "."), nil
}

// Each helper handles one request. Pin both roots before walking. On APFS
// walk the clone, elsewhere validate as we copy. Never skip a failed entry.
func captureReplyTree(src *os.File, dst int, name string) (int64, error) {
	cwd, err := os.Open(".")
	if err != nil {
		return 0, err
	}
	defer cwd.Close()
	defer cwd.Chdir()
	err = cloneDirectory(int(src.Fd()), dst, name)
	cloned := err == nil
	var from, to *os.Root
	if !cloned {
		if errors.Is(err, unix.ENOSPC) || errors.Is(err, fs.ErrExist) {
			return 0, err
		}
		if err = src.Chdir(); err != nil {
			return 0, err
		}
		from, err = os.OpenRoot(".")
		if err != nil {
			return 0, err
		}
		defer from.Close()
	}
	if err = unix.Fchdir(dst); err != nil {
		return 0, err
	}
	if !cloned {
		if err = os.Mkdir(name, 0700); err != nil {
			return 0, err
		}
	}
	to, err = os.OpenRoot(name)
	if err != nil {
		return 0, err
	}
	defer to.Close()
	if cloned {
		from = to
	}
	var size, plain, device int64
	var links []string
	type directory struct {
		path string
		mode fs.FileMode
	}
	var dirs []directory
	err = fs.WalkDir(from.FS(), ".", func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		info, err := d.Info()
		if err != nil {
			return err
		}
		stat := info.Sys().(*syscall.Stat_t)
		if path == "." {
			device = int64(stat.Dev)
		}
		lower := "/" + strings.ToLower(path)
		if !utf8.ValidString(path) || d.IsDir() != info.IsDir() || int64(stat.Dev) != device ||
			(strings.HasSuffix(lower, "/.git") && !info.IsDir()) ||
			strings.HasSuffix(lower, "/.git/commondir") || strings.HasSuffix(lower, "/.git/worktrees") ||
			strings.HasSuffix(lower, "/.git/objects/info/alternates") ||
			(strings.Contains(lower, "/.git/") && strings.HasSuffix(lower, ".lock")) {
			return errUnstable
		}
		size += 512 + stat.Blocks*512
		switch {
		case info.IsDir():
			if !cloned {
				dirs = append(dirs, directory{path, info.Mode().Perm()})
				if path != "." {
					return to.Mkdir(path, 0700)
				}
			}
		case info.Mode()&fs.ModeSymlink != 0:
			links = append(links, path)
			if !cloned {
				link, err := from.Readlink(path)
				if err != nil {
					return err
				}
				return to.Symlink(link, path)
			}
		case info.Mode().IsRegular():
			if !cloned {
				return copyReplyFile(from, to, path, info, &plain)
			}
		default:
			return errUnstable
		}
		return nil
	})
	if err != nil {
		return 0, err
	}
	// Check the whole link chain against the captured tree, including forward links.
	for _, link := range links {
		if _, err = to.Stat(link); err != nil {
			return 0, errUnstable
		}
	}
	for i := len(dirs) - 1; i >= 0; i-- {
		if err = to.Chmod(dirs[i].path, dirs[i].mode); err != nil {
			return 0, err
		}
	}
	return max(size, plain), nil
}

func copyReplyFile(from, to *os.Root, path string, info fs.FileInfo, plain *int64) error {
	src, err := from.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return err
	}
	defer src.Close()
	before, err := src.Stat()
	if err != nil || !os.SameFile(info, before) || !before.Mode().IsRegular() || changed(info, before) {
		return errUnstable
	}
	dst, err := to.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	if err = cloneReplyFile(src, dst); err != nil && !errors.Is(err, unix.ENOSPC) {
		*plain += before.Size()
		if *plain > maxPlainBytes {
			err = errPlainLimit
		} else {
			_, err = io.CopyN(dst, src, before.Size())
		}
	}
	if err == nil {
		err = dst.Chmod(before.Mode().Perm())
	}
	if err = errors.Join(err, dst.Close()); err != nil {
		return err
	}
	after, err := src.Stat()
	if err != nil || changed(before, after) {
		return errUnstable
	}
	return to.Chtimes(path, time.Now(), before.ModTime())
}

func changed(before, after fs.FileInfo) bool {
	return before.Size() != after.Size() || !before.ModTime().Equal(after.ModTime()) || replyChange(before) != replyChange(after)
}
