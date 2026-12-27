package main

import (
	"errors"
	"golang.org/x/sys/unix"
	"os"
	"path/filepath"
	"testing"
)

// Run in a disposable Linux mount namespace. Docker bind-mounts two named
// volumes even when Agent home and Runner data share a device number.
func TestReplyVolumes(t *testing.T) {
	if os.Getenv("OPENSTEER_TEST_MOUNTS") != "1" {
		t.Skip("needs a private mount namespace")
	}
	dir := t.TempDir()
	t.Chdir(dir)
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	for _, name := range []string{"home", "store"} {
		path := filepath.Join(dir, name)
		must(os.Mkdir(path, 0700))
		must(unix.Mount(path, path, "", unix.MS_BIND, ""))
		defer unix.Unmount(path, unix.MNT_DETACH)
	}
	home, store := filepath.Join(dir, "home"), filepath.Join(dir, "store")
	must(os.Mkdir("home/project", 0700))
	must(os.WriteFile("home/project/.env", []byte("first"), 0600))
	op := replyOperation{Op: "save", Key: "save-run_11111111-1111-4111-8111-111111111111-1", Folder: "project", Max: 1 << 30}
	must(op.run(store, home))
	must(os.WriteFile(home+"/project/.env", []byte("next"), 0600))
	op.Op = "open"
	op.Folder = "Forks/try-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	must(op.run(store, home))
	got, err := os.ReadFile(home + "/" + op.Folder + "/.env")
	must(err)
	if string(got) != "first" {
		t.Fatal("changed the copy")
	}
	entries, err := os.ReadDir(home + "/Forks")
	must(err)
	if len(entries) != 1 {
		t.Fatal("left a stage behind")
	}
	if err = op.run(store, home); !errors.Is(err, unix.EEXIST) {
		t.Fatalf("overwrote a working folder: %v", err)
	}
}
