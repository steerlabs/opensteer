//go:build darwin || linux

package main

import (
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	"golang.org/x/sys/unix"
)

type replyOperation struct {
	Op, Key, Folder, ID string
	Max                 int64
	Remove              []string
}

type replyManifest struct {
	Version  int           `json:"version"`
	ID       string        `json:"id"`
	Home     string        `json:"home"`
	Source   string        `json:"source"`
	SourceID replyIdentity `json:"sourceId"`
	Bytes    int64         `json:"bytes"`
	SavedAt  int64         `json:"savedAt"`
	key      string
}

// In particular, ext4 can reuse the inode as soon as a folder disappears.
type replyIdentity struct {
	directoryIdentityResult
	Created int64 `json:"created"`
}

func replyID(parent int, name string, st nodeStat) replyIdentity {
	return replyIdentity{directoryIdentityFromStat(st), birthTimeAt(parent, name)}
}

const replyUUID = `[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}`

var forkName = regexp.MustCompile(`^Forks/try-[a-f0-9]{32}$`)
var savedKey = regexp.MustCompile(`^save-run_` + replyUUID + `-[0-9]+$`)
var savedID = regexp.MustCompile(`^` + replyUUID + `$`)

func (m replyManifest) valid() bool {
	_, _, err := relativeParts(m.Source, false)
	return err == nil && filepath.IsAbs(m.Home) && m.Version == 1 && savedID.MatchString(m.ID) && m.Bytes > 0 && m.SavedAt > 0
}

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
	if err = unix.Fstat(fd, &st); err != nil || (create && st.Mode&0077 != 0) {
		unix.Close(fd)
		return nil, errUnstable
	}
	return &filesystemRoot{fd: fd, device: uint64(st.Dev)}, nil
}

// Only private stages and discarded saves enter here. Never descend through
// a link or mount. Go's module cache, for example, has read-only directories.
func removeReply(root *filesystemRoot, parent int, name string) error {
	st, err := root.statNodeAt(parent, name)
	if err != nil {
		return err
	}
	if st.kind != "directory" {
		return unix.Unlinkat(parent, name, 0)
	}
	fd, err := root.openDirectoryAt(parent, name)
	if err != nil {
		return err
	}
	dir := os.NewFile(uintptr(fd), name)
	defer dir.Close()
	if err := dir.Chmod(0700); err != nil {
		return err
	}
	names, err := dir.Readdirnames(-1)
	if err != nil {
		return err
	}
	for _, child := range names {
		if err := removeReply(root, fd, child); err != nil {
			return err
		}
	}
	return unix.Unlinkat(parent, name, unix.AT_REMOVEDIR)
}

// Never follow even a manifest or receipt link. One damaged save must not
// prevent access to other replies.
func readReplyRecord(root *filesystemRoot, path string, target any) error {
	fd, st, err := root.openNode(strings.Split(path, "/"))
	if err != nil {
		return err
	}
	file := os.NewFile(uintptr(fd), path)
	defer file.Close()
	if st.kind != "file" {
		return errUnstable
	}
	if st.size > 32768 {
		return errUnstable
	}
	data, err := io.ReadAll(io.LimitReader(file, 32769))
	if err != nil {
		return err
	}
	return json.Unmarshal(data, target)
}

func writeReplyRecord(path string, value any) error {
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	err = json.NewEncoder(file).Encode(value)
	return errors.Join(err, file.Close())
}

func runReplyTree(args []string) error {
	var op replyOperation
	if len(args) != 3 || json.Unmarshal([]byte(args[2]), &op) != nil {
		return errUnstable
	}
	result, err := op.run(args[0], args[1])
	if err != nil {
		reason := "unavailable"
		switch {
		case errors.Is(err, unix.ENOSPC), errors.Is(err, unix.EDQUOT):
			reason = "full"
		case errors.Is(err, errPlainLimit):
			reason = "size"
		}
		result = map[string]string{"reason": reason}
	}
	return json.NewEncoder(os.Stdout).Encode(result)
}

func (op replyOperation) run(path, homePath string) (any, error) {
	if strings.HasPrefix(path+"/", homePath+"/") || strings.HasPrefix(homePath+"/", path+"/") {
		return nil, errUnstable
	}
	home, err := replyRoot(homePath, false)
	if err != nil {
		return nil, err
	}
	defer home.close()
	store, err := replyRoot(path, true)
	if err != nil {
		return nil, err
	}
	defer store.close()
	if store.device != home.device {
		return nil, errUnstable
	}
	// One lock per private store. After a killed helper no other process can
	// still be writing a previous stage once this lock has been acquired.
	if err = unix.Flock(store.fd, unix.LOCK_EX); err != nil {
		return nil, err
	}
	if err = unix.Fchdir(store.fd); err != nil {
		return nil, err
	}
	entries, err := os.ReadDir(".")
	if err != nil {
		return nil, err
	}
	var saves []replyManifest
	var total int64
	keys := []string{}
	var selected *replyManifest
	for _, entry := range entries {
		key := entry.Name()
		switch {
		case strings.HasPrefix(key, "stage-"):
			_ = removeReply(store, store.fd, key)
		case op.Op == "clean" && strings.HasPrefix(key, "work-"):
			folder := "Forks/" + key[5:]
			if !forkName.MatchString(folder) {
				continue
			}
			if slices.Contains(op.Remove, folder) {
				discardFork(home, store, folder, key)
			} else if info, e := entry.Info(); e == nil && time.Since(info.ModTime()) > time.Hour {
				keys = append(keys, folder)
			}
		case strings.HasPrefix(key, "save-"):
			m := replyManifest{key: key}
			if !savedKey.MatchString(key) || !entry.IsDir() || slices.Contains(op.Remove, key) ||
				readReplyRecord(store, key+"/manifest.json", &m) != nil || !m.valid() || m.Bytes > op.Max {
				_ = removeReply(store, store.fd, key)
				continue
			}
			tree, e := pinReplySource(store, key+"/tree")
			if e != nil {
				_ = removeReply(store, store.fd, key)
				continue
			}
			tree.Close()
			if m.Home == homePath {
				if op.Op == "clean" || op.Key == key {
					dir, e := pinReplySource(home, m.Source)
					if errors.Is(e, fs.ErrNotExist) {
						_ = removeReply(store, store.fd, key)
						continue
					}
					if e == nil {
						st, statErr := statNodeHandle(int(dir.Fd()))
						id := replyID(int(dir.Fd()), ".", st)
						dir.Close()
						if statErr == nil && id != m.SourceID {
							_ = removeReply(store, store.fd, key)
							continue
						}
					}
				}
				if key == op.Key {
					selected = &m
				}
				keys = append(keys, key)
			}
			saves = append(saves, m)
			total += m.Bytes
		}
	}
	if op.Op == "clean" {
		return keys, nil
	}
	if !savedKey.MatchString(op.Key) {
		return nil, errUnstable
	}
	if op.Op == "open" && selected == nil {
		return map[string]string{"reason": "missing"}, nil
	}
	if op.Op == "save" && selected != nil {
		return map[string]string{"savedId": selected.ID}, nil
	}
	stage, err := os.MkdirTemp(".", "stage-")
	if err != nil {
		return nil, err
	}
	defer removeReply(store, store.fd, stage)
	fd, err := store.openDirectoryAt(store.fd, stage)
	if err != nil {
		return nil, err
	}
	defer unix.Close(fd)
	if op.Op == "open" && forkName.MatchString(op.Folder) {
		return op.open(home, store, fd, selected.ID)
	}
	if op.Op != "save" || !savedID.MatchString(op.ID) {
		return nil, errUnstable
	}
	src, err := pinReplySource(home, op.Folder)
	if err != nil {
		return nil, err
	}
	defer src.Close()
	size, err := captureReplyTree(src, fd, "tree")
	if err != nil {
		return nil, err
	}
	source, err := statNodeHandle(int(src.Fd()))
	if err != nil {
		return nil, err
	}
	m := replyManifest{Version: 1, ID: op.ID, Home: homePath, Source: op.Folder,
		SourceID: replyID(int(src.Fd()), ".", source), Bytes: size + 8192, SavedAt: time.Now().UnixMilli()}
	if m.Bytes > op.Max {
		return nil, errPlainLimit
	}
	if err = writeReplyRecord(stage+"/manifest.json", m); err != nil {
		return nil, err
	}
	slices.SortFunc(saves, func(a, b replyManifest) int { return int(a.SavedAt - b.SavedAt) })
	for i, save := range saves {
		if total+m.Bytes <= op.Max && len(saves)-i < 64 {
			break
		}
		if removeReply(store, store.fd, save.key) == nil {
			total -= save.Bytes
		}
	}
	if total+m.Bytes > op.Max {
		return nil, errPlainLimit
	}
	if err = publishReply(store.fd, stage, store.fd, op.Key); err != nil {
		return nil, err
	}
	return map[string]string{"savedId": op.ID}, nil
}

func (op replyOperation) open(home, store *filesystemRoot, fd int, id string) (any, error) {
	src, err := pinReplySource(store, op.Key+"/tree")
	if err != nil {
		return nil, err
	}
	defer src.Close()
	if _, err = captureReplyTree(src, fd, "tree"); err != nil {
		return nil, err
	}
	dest, name, err := home.openParent(strings.Split(op.Folder, "/"), true)
	if err != nil {
		return nil, err
	}
	defer unix.Close(dest)
	st, err := store.statNodeAt(fd, "tree")
	if err != nil {
		return nil, err
	}
	receipt := "work-" + name
	if err = writeReplyRecord(receipt, replyID(fd, "tree", st)); err != nil {
		return nil, err
	}
	if err = publishReply(fd, "tree", dest, name); err != nil {
		os.Remove(receipt)
		return nil, err
	}
	return map[string]string{"savedId": id}, nil
}

func discardFork(home, store *filesystemRoot, folder, receipt string) {
	var expected replyIdentity
	if readReplyRecord(store, receipt, &expected) != nil {
		return
	}
	parent, name, err := home.openParent(strings.Split(folder, "/"), false)
	if err != nil {
		return
	}
	defer unix.Close(parent)
	st, err := home.statNodeAt(parent, name)
	trash := "discard-" + name
	if errors.Is(err, unix.ENOENT) {
		// A crash may interrupt removal after the move into private storage.
		moved, e := store.statNodeAt(store.fd, trash)
		if errors.Is(e, unix.ENOENT) || (e == nil && replyID(store.fd, trash, moved) == expected && removeReply(store, store.fd, trash) == nil) {
			os.Remove(receipt)
		}
		return
	}
	if err != nil || st.kind != "directory" || replyID(parent, name, st) != expected {
		return
	}
	// Quarantine first, then verify the moved object again before any chmod.
	if publishReply(parent, name, store.fd, trash) != nil {
		return
	}
	st, err = store.statNodeAt(store.fd, trash)
	if err != nil || replyID(store.fd, trash, st) != expected {
		_ = publishReply(store.fd, trash, parent, name)
		return
	}
	if removeReply(store, store.fd, trash) == nil {
		os.Remove(receipt)
	}
}
