package main

import (
	"reflect"
	"runtime"
	"testing"
)

// "All files and commands" opens the computer's own volumes. A folder the person saved on
// another one, such as a mapped network drive, could be reached before and still can.
func TestTransferSharesKeepSavedFoldersOnOtherVolumes(t *testing.T) {
	volume, inside, outside := "/volume", "/volume/Projects", "/mapped/Projects"
	if runtime.GOOS == "windows" {
		volume, inside, outside = "C:/", "C:/Projects", "Z:/Projects"
	}
	saved := []shellSharePolicy{{Mode: "read-write", Path: inside}, {Mode: "read", Path: outside}}
	all := shellTransferShares(shellPolicy{Commands: true, Shares: saved}, []string{volume})
	want := []shellSharePolicy{{Mode: "read-write", Path: volume}, {Mode: "read-write", Path: outside}}
	if !reflect.DeepEqual(all, want) {
		t.Fatalf("with commands = %v, want %v", all, want)
	}
	if only := shellTransferShares(shellPolicy{Shares: saved}, []string{volume}); !reflect.DeepEqual(only, saved) {
		t.Fatalf("without commands = %v, want %v", only, saved)
	}
}
