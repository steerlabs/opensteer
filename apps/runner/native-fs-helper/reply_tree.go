//go:build darwin || linux

package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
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
	Bytes      int64  `json:"bytes"`
	Plain      int64  `json:"plain"`
	Private    int64  `json:"private"`
	Identity   string `json:"identity"`
	freshEmpty []string
	Contents   string `json:"contents"`
}

// Only statistics and a closed set of refusals cross this local process boundary.
// The Runner publishes the entire stage or discards it on any failure or timeout.
func runReplyTree(args []string) error {
	var stats replyTree
	var err error
	switch len(args) {
	case 1:
		stats, err = inspectReplyTree(args[0])
	case 2:
		stats, err = captureReplyTree(args[0], args[1])
	default:
		return errors.ErrUnsupported
	}
	if err == nil {
		return json.NewEncoder(os.Stdout).Encode(stats)
	}
	reason := "unavailable"
	switch {
	case errors.Is(err, syscall.ENOSPC), errors.Is(err, syscall.EDQUOT):
		reason = "full"
	case errors.Is(err, syscall.EXDEV):
		reason = "disk"
	case errors.Is(err, errPlainLimit):
		reason = "size"
	case errors.Is(err, errUnstable):
		reason = "changed"
	case errors.Is(err, errGit):
		reason = "git"
	case errors.Is(err, errLink):
		reason = "link"
	case errors.Is(err, errSpecial):
		reason = "special"
	}
	return json.NewEncoder(os.Stdout).Encode(map[string]string{"reason": reason})
}

var errGit = errors.New("git")
var errLink = errors.New("link")
var errSpecial = errors.New("special")

func inspectReplyTree(path string) (replyTree, error) {
	var stats replyTree
	root, err := os.OpenRoot(path)
	if err != nil {
		return stats, err
	}
	defer root.Close()
	contents, identity := sha256.New(), sha256.New()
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
			return errSpecial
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
			return errGit
		}
		// APFS doesn't attribute directory records to individual files. Reserve
		// 512 bytes per name for inode, directory and extent records, plus allocated
		// directory blocks on filesystems that account for them separately.
		stats.Bytes += 512
		var size int64
		var link string
		switch {
		case info.IsDir():
			stats.Bytes += stat.Blocks * 512
		case info.Mode().IsRegular():
			size = info.Size()
			if size == 0 && info.ModTime().After(recent) {
				stats.freshEmpty = append(stats.freshEmpty, name)
			}
			stats.Private += privateBytes(file, stat.Blocks*512)
		case info.Mode()&fs.ModeSymlink != 0:
			link, err = root.Readlink(name)
			if err != nil || filepath.IsAbs(link) {
				return errLink
			}
			// Root follows the entire chain, without allowing a step out and back.
			if _, err := root.Stat(name); err != nil {
				return errLink
			}
			stats.Bytes += stat.Blocks * 512
		default:
			return errSpecial
		}
		fmt.Fprintf(contents, "%q:%d:%d:%q\n", name, info.Mode(), size, link)
		// Renaming the whole tree changes the root ctime, not its contents.
		var change int64
		if name != "." {
			change = replyChange(info)
		}
		fmt.Fprintf(identity, "%d:%d:%d\n", stat.Ino, info.ModTime().UnixNano(), change)
		return nil
	})
	stats.Bytes += stats.Private
	stats.Contents = hex.EncodeToString(contents.Sum(nil))
	io.WriteString(identity, stats.Contents)
	stats.Identity = hex.EncodeToString(identity.Sum(nil))
	return stats, err
}

func captureReplyTree(source, target string) (replyTree, error) {
	var plain int64
	// A single APFS operation takes the live tree before *any* per-file walk.
	if err := cloneDirectory(source, target); err != nil {
		if errors.Is(err, syscall.ENOSPC) || errors.Is(err, fs.ErrExist) {
			return replyTree{}, err
		}
		// Never remove an existing target. The fallback starts with an
		// exclusive mkdir and the parent owns cleanup of its private stage.
		var err error
		plain, err = copyReplyFiles(source, target)
		if err != nil {
			return replyTree{}, err
		}
	}
	return checkCapturedTree(source, target, plain)
}

// Truncate followed by write is two operations, even on a clone-capable
// filesystem. Give recent zero-length files a chance to settle. Only retry
// affected names, never walk the live tree a second time.
func checkCapturedTree(source, target string, plain int64) (replyTree, error) {
	stats, err := inspectReplyTree(target)
	if err != nil || len(stats.freshEmpty) == 0 {
		stats.Plain = plain
		return stats, err
	}
	root, err := os.OpenRoot(source)
	if err != nil {
		return replyTree{}, err
	}
	defer root.Close()
	time.Sleep(12 * time.Millisecond)
	changed := false
	for _, name := range stats.freshEmpty {
		dest := filepath.Join(target, name)
		empty, err := os.Stat(dest)
		if err != nil {
			return replyTree{}, err
		}
		live, err := root.Lstat(name)
		if errors.Is(err, fs.ErrNotExist) || (err == nil && (!live.Mode().IsRegular() ||
			(live.Size() == 0 && live.ModTime().Equal(empty.ModTime())))) {
			continue
		}
		if err != nil {
			return replyTree{}, err
		}
		// The sibling is inside the Runner's private stage, outside the tree.
		tmp := target + ".retry"
		n, err := copyStableFile(root, name, tmp, plain, true)
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil {
			return replyTree{}, err
		}
		if err := os.Rename(tmp, dest); err != nil {
			return replyTree{}, err
		}
		plain += n
		changed = true
	}
	if changed {
		stats, err = inspectReplyTree(target)
	}
	stats.Plain = plain
	return stats, err
}

// Directory entries can arrive and leave while other people work. A stable
// open file remains a valid version even if the live name is replaced.
func copyReplyFiles(source, target string) (int64, error) {
	root, err := os.OpenRoot(source)
	if err != nil {
		return 0, err
	}
	defer root.Close()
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
			return errSpecial
		}
		return nil
	})
	if err != nil {
		return 0, err
	}
	for i := len(dirs) - 1; i >= 0; i-- {
		if err := restoreReplyMode(dirs[i].path, dirs[i].info); err != nil {
			return 0, err
		}
	}
	return plain, nil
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
	for attempt := 0; attempt < 64; attempt++ {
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
	if !before.Mode().IsRegular() {
		return 0, errSpecial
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
