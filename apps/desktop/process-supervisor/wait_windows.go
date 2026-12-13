//go:build windows

package main

import "os"

// Windows never reports which signal ended a target (it has none): every stop counts as sent.
func endedWithoutReaping(_ int) bool {
	return false
}

func adoptedChildSignals() []os.Signal {
	return nil
}
