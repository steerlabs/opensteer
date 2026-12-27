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
	stats, err := captureReplyTree(src, dst)
	must(err)
	if stats.Bytes >= int64(len(data)) && stats.Plain == 0 {
		t.Fatalf("charged shared data: %+v", stats)
	}
	must(os.WriteFile(filepath.Join(src, "large"), []byte("new"), 0600))
	if _, err := captureReplyTree(src, dst); err == nil {
		t.Fatal("overwrote a working folder")
	}
	got, err := os.ReadFile(filepath.Join(dst, "internal"))
	must(err)
	if !bytes.Equal(got, data) {
		t.Fatal("changed the copy")
	}
	after, err := inspectReplyTree(dst)
	must(err)
	if after.Identity != stats.Identity || after.Bytes < int64(len(data)) {
		t.Fatalf("lost retained blocks: before %+v after %+v", stats, after)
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
	stats, err := checkCapturedTree(source, target, 0)
	if err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(filepath.Join(target, "changed"))
	if err != nil || string(got) != "finished" {
		t.Fatalf("got %q, %v", got, err)
	}
	after, err := inspectReplyTree(target)
	if err != nil || after.Identity != stats.Identity {
		t.Fatal("unstable identity after recovery", err)
	}
	if b, err := os.ReadFile(filepath.Join(target, "empty")); err != nil || len(b) != 0 {
		t.Fatal("empty file changed", err)
	}
}
