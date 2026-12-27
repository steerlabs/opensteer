package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestCloneDirectory(t *testing.T) {
	root := t.TempDir()
	src, dst := filepath.Join(root, "src"), filepath.Join(root, "dst")
	if err := os.Mkdir(src, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(src, "file"), []byte("one"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := cloneDirectory(src, dst); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(src, "file"), []byte("two"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := cloneDirectory(src, dst); err == nil {
		t.Fatal("replaced an existing directory")
	}
	if data, err := os.ReadFile(filepath.Join(dst, "file")); err != nil || string(data) != "one" {
		t.Fatalf("clone changed: %s, %v", data, err)
	}
}
