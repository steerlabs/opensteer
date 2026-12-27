//go:build darwin || linux

package main

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestReplyTree(t *testing.T) {
	path := t.TempDir()
	src, dst := filepath.Join(path, "project"), filepath.Join(path, "copy")
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(os.Mkdir(src, 0700))
	data := bytes.Repeat([]byte("x"), 2<<20)
	must(os.WriteFile(filepath.Join(src, "large"), data, 0600))
	must(os.Symlink("large", filepath.Join(src, "internal")))
	source, err := os.Open(src)
	must(err)
	defer source.Close()
	parent, err := os.Open(path)
	must(err)
	defer parent.Close()
	_, err = captureReplyTree(source, int(parent.Fd()), "copy")
	must(err)
	must(os.WriteFile(filepath.Join(src, "large"), []byte("new"), 0600))
	if _, err := captureReplyTree(source, int(parent.Fd()), "copy"); err == nil {
		t.Fatal("overwrote a working folder")
	}
	got, err := os.ReadFile(filepath.Join(dst, "internal"))
	must(err)
	if !bytes.Equal(got, data) {
		t.Fatal("changed the copy")
	}
}

func TestChangedOrUnreadableReplyFile(t *testing.T) {
	dir := t.TempDir()
	input := filepath.Join(dir, "score")
	if err := os.WriteFile(input, []byte("first"), 0600); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(input)
	if err != nil {
		t.Fatal(err)
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	out, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer out.Close()
	if err := os.Truncate(input, 10); err != nil {
		t.Fatal(err)
	}
	if err = copyReplyFile(root, out, "score", info, new(int64)); !errors.Is(err, errUnstable) {
		t.Fatalf("changed file accepted: %v", err)
	}
	if err := os.Remove(input); err != nil {
		t.Fatal(err)
	}
	if err = copyReplyFile(root, out, "score", info, new(int64)); err == nil {
		t.Fatal("silently skipped missing file")
	}
	if err := os.Mkdir(input, 0700); err != nil {
		t.Fatal(err)
	}
	if err = copyReplyFile(root, out, "score", info, new(int64)); !errors.Is(err, errUnstable) {
		t.Fatalf("directory swap accepted: %v", err)
	}
}

func TestPinnedReplySource(t *testing.T) {
	dir := t.TempDir()
	live := filepath.Join(dir, "project")
	outside := filepath.Join(dir, "other")
	for _, p := range []string{live, outside} {
		if err := os.MkdirAll(filepath.Join(p, "task"), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(p, "task", "score"), []byte(p), 0600); err != nil {
			t.Fatal(err)
		}
	}
	home, err := openFilesystemRoot(dir, false)
	if err != nil {
		t.Fatal(err)
	}
	defer home.close()
	src, err := pinReplySource(home, "project/task")
	if err != nil {
		t.Fatal(err)
	}
	defer src.Close()
	if err := os.Rename(live, live+"-old"); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, live); err != nil {
		t.Fatal(err)
	}
	if _, err := pinReplySource(home, "project/task"); err == nil {
		t.Fatal("followed a link above the folder")
	}
	if _, err := captureReplyTree(src, home.fd, "copy"); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(filepath.Join(dir, "copy", "score"))
	if err != nil || string(got) != live {
		t.Fatalf("wrong project %q %v", got, err)
	}
}

// Even an empty folder claimed after preparation belongs to someone else.
func TestPublishRefusesReplacement(t *testing.T) {
	dir := t.TempDir()
	for _, name := range []string{"mine", "theirs"} {
		if err := os.Mkdir(filepath.Join(dir, name), 0700); err != nil {
			t.Fatal(err)
		}
	}
	fd, err := os.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer fd.Close()
	if err := publishReply(int(fd.Fd()), "mine", int(fd.Fd()), "theirs"); err == nil {
		t.Fatal("replaced an empty folder")
	}
}
