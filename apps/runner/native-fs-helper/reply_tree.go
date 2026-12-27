//go:build darwin || linux

package main

import (
	"bytes"
	"crypto/sha256"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"

	"golang.org/x/sys/unix"
)

const maxPlainBytes = 128 << 20

var errPlainLimit = errors.New("size")
var errUnstable = errors.New("changed")

type replyTree struct {
	Bytes      int64
	freshEmpty []string
}

// Hold the directory itself across both the clone and any checks of recently
// emptied files. A rename of any ancestor cannot redirect either operation.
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

// The helper handles one request per process. Convert a pinned descriptor
// to an os.Root without reopening any part of the original path by name.
func captureReplyTree(src *os.File, dst int, name string) (int64, error) {
	cwd, err := os.Open(".")
	if err != nil {
		return 0, err
	}
	defer cwd.Close()
	defer cwd.Chdir()
	if err := src.Chdir(); err != nil {
		return 0, err
	}
	root, err := os.OpenRoot(".")
	if err != nil {
		return 0, err
	}
	defer root.Close()
	if err := unix.Fchdir(dst); err != nil {
		return 0, err
	}
	if err := cloneDirectory(int(src.Fd()), dst, name); err != nil {
		if errors.Is(err, syscall.ENOSPC) || errors.Is(err, fs.ErrExist) {
			return 0, err
		}
		return copyReplyFiles(root, name)
	}
	return checkCapturedTree(root, name, 0)
}

func inspectReplyTree(path string) (replyTree, error) {
	var stats replyTree
	root, err := os.OpenRoot(path)
	if err != nil {
		return stats, err
	}
	defer root.Close()
	recent := time.Now().Add(-30 * time.Second)
	var device uint64
	err = filepath.WalkDir(path, func(file string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		name, err := filepath.Rel(path, file)
		if err != nil {
			return err
		}
		if !utf8.ValidString(name) {
			return errUnstable
		}
		info, err := d.Info()
		if err != nil {
			return err
		}
		stat := info.Sys().(*syscall.Stat_t)
		if name == "." {
			if !info.IsDir() {
				return errUnstable
			}
			device = uint64(stat.Dev)
		} else if uint64(stat.Dev) != device {
			return syscall.EXDEV
		}
		lower := "/" + strings.ToLower(name)
		if (strings.HasSuffix(lower, "/.git") && !info.IsDir()) ||
			strings.HasSuffix(lower, "/.git/commondir") || strings.HasSuffix(lower, "/.git/worktrees") ||
			strings.HasSuffix(lower, "/.git/objects/info/alternates") ||
			(strings.Contains(lower, "/.git/") && strings.HasSuffix(lower, ".lock")) {
			return errUnstable
		}
		stats.Bytes += 512 + stat.Blocks*512
		switch {
		case info.IsDir():
		case info.Mode().IsRegular():
			if info.Size() == 0 && info.ModTime().After(recent) {
				stats.freshEmpty = append(stats.freshEmpty, name)
			}
		case info.Mode()&fs.ModeSymlink != 0:
			// The private clone is immutable. Follow the entire chain under
			// the pinned root, never a step outside it, even for a broken link.
			if _, err := root.Stat(name); err != nil {
				return errUnstable
			}
		default:
			return errUnstable
		}
		return nil
	})
	return stats, err
}

// Truncate followed by write is two operations, even on a clone-capable
// filesystem. Give recent zero-length files a chance to settle. Only retry
// affected names, never walk the live tree a second time.
func checkCapturedTree(root *os.Root, target string, plain int64) (int64, error) {
	stats, err := inspectReplyTree(target)
	if err != nil || len(stats.freshEmpty) == 0 {
		return stats.Bytes, err
	}
	time.Sleep(12 * time.Millisecond)
	changed := false
	for _, name := range stats.freshEmpty {
		dest := filepath.Join(target, name)
		empty, err := os.Stat(dest)
		if err != nil {
			return 0, err
		}
		live, err := root.Lstat(name)
		if errors.Is(err, fs.ErrNotExist) || (err == nil && (!live.Mode().IsRegular() ||
			(live.Size() == 0 && live.ModTime().Equal(empty.ModTime())))) {
			continue
		}
		if err != nil {
			return 0, err
		}
		// The sibling is inside the Runner's private stage, outside the tree.
		tmp := target + ".retry"
		n, err := copyStableFile(root, name, tmp, plain, true)
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil {
			return 0, err
		}
		if err := os.Rename(tmp, dest); err != nil {
			return 0, err
		}
		plain += n
		changed = true
	}
	if changed {
		stats, err = inspectReplyTree(target)
	}
	return stats.Bytes, err
}

// Directory entries can arrive and leave while other people work. A stable
// open file remains a valid version even if the live name is replaced.
func copyReplyFiles(root *os.Root, target string) (int64, error) {
	top, err := root.Stat(".")
	if err != nil {
		return 0, err
	}
	var plain int64
	type directory struct {
		path string
		info fs.FileInfo
	}
	var dirs []directory
	err = fs.WalkDir(root.FS(), ".", func(name string, d fs.DirEntry, err error) error {
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		info, err := root.Lstat(name)
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		// WalkDir recurses according to the original entry. Never replace
		// a directory with a staged symlink and then descend through it.
		if d.IsDir() != info.IsDir() {
			return errUnstable
		}
		if info.Sys().(*syscall.Stat_t).Dev != top.Sys().(*syscall.Stat_t).Dev {
			return syscall.EXDEV
		}
		dest := filepath.Join(target, name)
		switch {
		case info.IsDir():
			if err := os.Mkdir(dest, 0700); err != nil {
				return err
			}
			dirs = append(dirs, directory{dest, info})
		case info.Mode()&fs.ModeSymlink != 0:
			link, err := root.Readlink(name)
			if errors.Is(err, fs.ErrNotExist) {
				return nil
			}
			if err != nil {
				return err
			}
			return os.Symlink(link, dest)
		case info.Mode().IsRegular():
			n, err := copyStableFile(root, name, dest, plain, false)
			if errors.Is(err, fs.ErrNotExist) {
				return nil
			}
			plain += n
			return err
		default:
			return errUnstable
		}
		return nil
	})
	if err != nil {
		return 0, err
	}
	// Keep directories writable until the last empty-file retry has finished.
	size, err := checkCapturedTree(root, target, plain)
	if err != nil {
		return 0, err
	}
	for i := len(dirs) - 1; i >= 0; i-- {
		if err := restoreReplyMode(dirs[i].path, dirs[i].info); err != nil {
			return 0, err
		}
	}
	return size, nil
}

func restoreReplyMode(path string, info fs.FileInfo) error {
	if err := os.Chmod(path, info.Mode().Perm()); err != nil {
		return err
	}
	return os.Chtimes(path, time.Now(), info.ModTime())
}

func copyPlain(src, dst *os.File, size, used int64) error {
	if size > maxPlainBytes-used {
		return errPlainLimit
	}
	// Timestamps alone can miss in-place writes inside one filesystem tick.
	// Require a second matching read from the same open file. Bound both
	// reads even when a writer appends continuously.
	first, second := sha256.New(), sha256.New()
	_, err := io.CopyN(io.MultiWriter(dst, first), src, size)
	if err == nil {
		// ext4 serializes SEEK_HOLE with buffered writes on the inode.
		// Let a multi-page write finish before the independent ReadAt.
		// Filesystems without hole seeking still get both content checks.
		_, _ = unix.Seek(int(src.Fd()), 0, unix.SEEK_HOLE)
		_, err = io.CopyN(second, io.NewSectionReader(src, 0, size), size)
	}
	if errors.Is(err, io.EOF) || (err == nil && !bytes.Equal(first.Sum(nil), second.Sum(nil))) {
		return errUnstable
	}
	return err
}

func copyStableFile(root *os.Root, name, dest string, used int64, recheckEmpty bool) (int64, error) {
	for attempt := 0; attempt < 8; attempt++ {
		n, err := copyReplyFile(root, name, dest, used)
		if err == nil && recheckEmpty {
			saved, e := os.Stat(dest)
			if e != nil {
				return 0, e
			}
			if saved.Size() == 0 {
				time.Sleep(12 * time.Millisecond)
				live, e := root.Lstat(name)
				if e == nil && (live.Size() != 0 || !live.ModTime().Equal(saved.ModTime())) {
					err = errUnstable
				}
			}
		}
		if !errors.Is(err, errUnstable) {
			return n, err
		}
		if err := os.Remove(dest); err != nil {
			return 0, err
		}
	}
	return 0, errUnstable
}

func copyReplyFile(root *os.Root, name, dest string, used int64) (int64, error) {
	src, err := root.OpenFile(name, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return 0, err
	}
	defer src.Close()
	before, err := src.Stat()
	if err != nil {
		return 0, err
	}
	top, err := root.Stat(".")
	if err != nil {
		return 0, err
	}
	if !before.Mode().IsRegular() || before.Sys().(*syscall.Stat_t).Dev != top.Sys().(*syscall.Stat_t).Dev {
		return 0, errUnstable
	}
	dst, err := os.OpenFile(dest, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return 0, err
	}
	var plain int64
	if err = cloneReplyFile(src, dst); err != nil && !errors.Is(err, syscall.ENOSPC) {
		plain = before.Size()
		err = copyPlain(src, dst, plain, used)
	}
	closeErr := dst.Close()
	if err != nil {
		return 0, err
	}
	if closeErr != nil {
		return 0, closeErr
	}
	after, err := src.Stat()
	if err != nil {
		return 0, err
	}
	if before.Size() != after.Size() || !before.ModTime().Equal(after.ModTime()) ||
		(after.Sys().(*syscall.Stat_t).Nlink != 0 && replyChange(before) != replyChange(after)) {
		return 0, errUnstable
	}
	return plain, restoreReplyMode(dest, before)
}
