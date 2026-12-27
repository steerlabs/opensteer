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

func TestPlainCopyBound(t *testing.T) {
	path := t.TempDir()
	src, err := os.CreateTemp(path, "file")
	if err != nil {
		t.Fatal(err)
	}
	defer src.Close()
	if err := src.Truncate(maxPlainBytes + 1); err != nil {
		t.Fatal(err)
	}
	if err := copyPlain(src, nil, maxPlainBytes+1, 0); !errors.Is(err, errPlainLimit) {
		t.Fatal(err)
	}
}

// A truncating writer may have finished its next write before the stage was
// checked. Re-read that file, leaving intentional empty files alone.
func TestRecentlyEmptiedFile(t *testing.T) {
	dir := t.TempDir()
	source, target := filepath.Join(dir, "live"), filepath.Join(dir, "stage")
	for _, d := range []string{source, target} {
		if err := os.Mkdir(d, 0700); err != nil {
			t.Fatal(err)
		}
		for _, name := range []string{"empty", "changed"} {
			if err := os.WriteFile(filepath.Join(d, name), nil, 0600); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := os.WriteFile(filepath.Join(source, "changed"), []byte("finished"), 0600); err != nil {
		t.Fatal(err)
	}
	root, err := os.OpenRoot(source)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	_, err = checkCapturedTree(root, target, 0)
	if err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(filepath.Join(target, "changed"))
	if err != nil || string(got) != "finished" {
		t.Fatalf("got %q, %v", got, err)
	}
	if b, err := os.ReadFile(filepath.Join(target, "empty")); err != nil || len(b) != 0 {
		t.Fatal("empty file changed", err)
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

func TestBrokenReplyIdentity(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "manifest.json")
	if err := os.WriteFile(path, []byte(`{"version":1,"id":"invalid","bytes":20,"savedAt":100,"home":"/home","source":"project"}`), 0600); err != nil {
		t.Fatal(err)
	}
	root, err := openFilesystemRoot(dir, false)
	if err != nil {
		t.Fatal(err)
	}
	defer root.close()
	var info replyManifest
	if readReplyRecord(root, "manifest.json", &info) == nil && info.valid() {
		t.Fatal("unusable identity was accepted")
	}
}
