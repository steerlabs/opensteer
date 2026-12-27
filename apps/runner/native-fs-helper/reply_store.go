//go:build darwin || linux

package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	"golang.org/x/sys/unix"
)

type replyOperation struct {
	Op, Key, Folder string
	Max             int64
}

type replySource struct {
	Path    string
	File    string
	Created int64
}

func sourceOf(dir *os.File, path string) (replySource, error) {
	st, err := statOpenFile(dir)
	return replySource{path, st.identity.fileID, birthTimeAt(int(dir.Fd()), ".")}, err
}

type replyManifest struct {
	Source  replySource
	Bytes   int64
	key     string
	created time.Time
}

const replyUUID = `[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}`

var forkName = regexp.MustCompile(`^Forks/try-[a-f0-9]{32}$`)
var savedKey = regexp.MustCompile(`^save-run_` + replyUUID + `-[0-9]+$`)

// Check each component including the private store's parents before creating
// anything. The two roots may be reached via different mounts from /.
func replyRoot(path string, create bool) (*filesystemRoot, error) {
	if !filepath.IsAbs(path) || filepath.Clean(path) != path || path == "/" {
		return nil, errUnstable
	}
	fd, err := unix.Open("/", unix.O_RDONLY|unix.O_DIRECTORY, 0)
	if err != nil {
		return nil, err
	}
	for _, part := range strings.Split(path[1:], "/") {
		const flags = unix.O_RDONLY | unix.O_DIRECTORY | unix.O_NOFOLLOW | unix.O_CLOEXEC
		next, e := unix.Openat(fd, part, flags, 0)
		if create && errors.Is(e, unix.ENOENT) {
			if e = unix.Mkdirat(fd, part, 0700); e == nil || errors.Is(e, unix.EEXIST) {
				next, e = unix.Openat(fd, part, flags, 0)
			}
		}
		unix.Close(fd)
		if e != nil {
			return nil, e
		}
		fd = next
	}
	var st unix.Stat_t
	if err = unix.Fstat(fd, &st); err != nil || (create && (st.Mode&0077 != 0 || st.Uid != uint32(os.Geteuid()))) {
		unix.Close(fd)
		return nil, errUnstable
	}
	return &filesystemRoot{fd: fd, device: uint64(st.Dev)}, nil
}

// Only stages and discarded saves enter here. Never descend through
// a link or mount. Go's module cache, for example, has read-only directories.
func removeReply(root *filesystemRoot, parent int, name string) error {
	st, err := root.statNodeAt(parent, name)
	if err != nil {
		return err
	}
	if st.kind != "directory" {
		return unix.Unlinkat(parent, name, 0)
	}
	if err = makeReplyReadable(parent, name); err != nil {
		return err
	}
	fd, err := root.openDirectoryAt(parent, name)
	if err != nil {
		return err
	}
	dir := os.NewFile(uintptr(fd), name)
	defer dir.Close()
	names, err := dir.Readdirnames(-1)
	if err != nil {
		return err
	}
	for _, child := range names {
		_ = removeReply(root, fd, child)
	}
	return unix.Unlinkat(parent, name, unix.AT_REMOVEDIR)
}

func (m *replyManifest) read(store *filesystemRoot, entry os.DirEntry) bool {
	info, err := entry.Info()
	if err != nil || !info.IsDir() || !savedKey.MatchString(m.key) {
		return false
	}
	m.created = info.ModTime()
	dir, err := store.openDirectoryAt(store.fd, m.key)
	if err != nil {
		return false
	}
	defer unix.Close(dir)
	tree, err := store.statNodeAt(dir, "tree")
	if err != nil || tree.kind != "directory" {
		return false
	}
	fd, st, err := store.openNodeAt(dir, "manifest.json")
	if err != nil {
		return false
	}
	defer unix.Close(fd)
	data, err := readRegularFile(fd, st)
	if err != nil || json.Unmarshal(data, m) != nil || m.Bytes <= 0 || time.Since(m.created) >= 7*24*time.Hour {
		return false
	}
	root, err := replyRoot(m.Source.Path, false)
	if err != nil {
		return false
	}
	defer root.close()
	source, err := statNodeHandle(root.fd)
	return err == nil && source.identity.fileID == m.Source.File && birthTimeAt(root.fd, ".") == m.Source.Created
}

func runReplyTree(args []string) error {
	var op replyOperation
	if len(args) != 3 || json.Unmarshal([]byte(args[2]), &op) != nil {
		return errUnstable
	}
	err := op.run(args[0], args[1])
	if err == nil {
		return json.NewEncoder(os.Stdout).Encode(map[string]bool{"copied": true})
	}
	reason := "unavailable"
	if errors.Is(err, unix.ENOENT) {
		reason = "missing"
	}
	return json.NewEncoder(os.Stdout).Encode(map[string]string{"reason": reason})
}

// The helper owns the cwd for this single operation. One lock excludes any
// other helper, so stages still here after acquiring it were interrupted.
func (op replyOperation) run(path, homePath string) error {
	store, err := replyRoot(path, op.Op != "purge")
	if err != nil {
		return err
	}
	defer store.close()
	if err = unix.Flock(store.fd, unix.LOCK_EX); err != nil {
		return err
	}
	if err = unix.Fchdir(store.fd); err != nil {
		return err
	}
	entries, err := os.ReadDir(".")
	if err != nil {
		return err
	}
	var saves []replyManifest
	var total int64
	found := false
	for _, entry := range entries {
		key := entry.Name()
		m := replyManifest{key: key}
		if !strings.HasPrefix(key, "save-") && !strings.HasPrefix(key, "stage-") {
			continue
		}
		if op.Op == "purge" || !m.read(store, entry) || m.Bytes > op.Max {
			// Retry on the next sweep. A damaged entry has no trustworthy size.
			_ = removeReply(store, store.fd, key)
			continue
		}
		if key == op.Key && strings.HasPrefix(m.Source.Path, homePath+"/") {
			found = true
		}
		saves = append(saves, m)
		total += m.Bytes
	}
	if op.Op == "sweep" || op.Op == "purge" {
		return nil
	}
	if !savedKey.MatchString(op.Key) || strings.HasPrefix(path+"/", homePath+"/") || strings.HasPrefix(homePath+"/", path+"/") {
		return errUnstable
	}
	home, err := replyRoot(homePath, false)
	if err != nil {
		return err
	}
	defer home.close()
	if op.Op == "open" {
		if !found {
			return unix.ENOENT
		}
		if !forkName.MatchString(op.Folder) {
			return errUnstable
		}
		src, err := pinReplySource(store, op.Key+"/tree")
		if err != nil {
			return err
		}
		defer src.Close()
		dest, name, err := home.openParent(strings.Split(op.Folder, "/"), true)
		if err != nil {
			return err
		}
		defer unix.Close(dest)
		// Agent home and the private store can be separate Docker volumes.
		// The final, no-replace rename must stay on the destination mount.
		if err = unix.Fchdir(dest); err != nil {
			return err
		}
		return stageReply(home, dest, "Unfinished fork-", name, src, nil)
	}
	if op.Op != "save" {
		return errUnstable
	}
	if found {
		return nil
	}
	src, err := pinReplySource(home, op.Folder)
	if err != nil {
		return err
	}
	defer src.Close()
	source, err := sourceOf(src, filepath.Join(homePath, op.Folder))
	if err != nil {
		return err
	}
	return stageReply(store, store.fd, "stage-", op.Key, src, func(stage string, size int64) error {
		m := replyManifest{Source: source, Bytes: size + 8192}
		if m.Bytes > op.Max {
			return errPlainLimit
		}
		data, err := json.Marshal(m)
		if err != nil {
			return err
		}
		if err = os.WriteFile(stage+"/manifest.json", data, 0600); err != nil {
			return err
		}
		slices.SortFunc(saves, func(a, b replyManifest) int { return a.created.Compare(b.created) })
		count := len(saves)
		for _, save := range saves {
			if total+m.Bytes <= op.Max && count < 64 {
				break
			}
			if removeReply(store, store.fd, save.key) == nil {
				total -= save.Bytes
				count--
			}
		}
		if total+m.Bytes > op.Max || count >= 64 {
			return errPlainLimit
		}
		return nil
	})
}

// Keeping the descriptor open also keeps the inode from being reused.
func (root *filesystemRoot) sameReplyDirectory(parent int, name string, fd int) bool {
	pinned, err := statNodeHandle(fd)
	if err != nil {
		return false
	}
	current, err := root.statNodeAt(parent, name)
	return err == nil && current.identity == pinned.identity
}

func stageReply(root *filesystemRoot, parent int, prefix, name string, src *os.File, save func(string, int64) error) (err error) {
	stage, err := os.MkdirTemp(".", prefix)
	if err != nil {
		return err
	}
	fd, err := root.openDirectoryAt(parent, stage)
	if err != nil {
		return err
	}
	defer unix.Close(fd)
	defer func() {
		if root.sameReplyDirectory(parent, stage, fd) {
			_ = unix.Unlinkat(parent, stage, unix.AT_REMOVEDIR)
		}
	}()

	err = cloneDirectory(int(src.Fd()), fd, "tree")
	cloned := err == nil
	if !cloned {
		if errors.Is(err, unix.ENOSPC) || errors.Is(err, os.ErrExist) {
			return err
		}
		if err = unix.Mkdirat(fd, "tree", 0700); err != nil {
			return err
		}
	}
	tree, err := root.openDirectoryAt(fd, "tree")
	if err != nil {
		return err
	}
	defer unix.Close(tree)
	ours := func() bool {
		return root.sameReplyDirectory(parent, stage, fd) && root.sameReplyDirectory(fd, "tree", tree)
	}
	defer func() {
		if err != nil && ours() {
			_ = removeReply(root, fd, "tree")
			if save != nil {
				_ = unix.Unlinkat(fd, "manifest.json", 0)
			}
		}
	}()
	size, err := captureReplyTree(src, tree, cloned)
	if err != nil {
		return err
	}
	if save != nil {
		if err = save(stage, size); err != nil {
			return err
		}
	}
	if !ours() {
		return errUnstable
	}
	if save == nil {
		return publishReply(fd, "tree", parent, name)
	}
	return publishReply(parent, stage, parent, name)
}
