//go:build !darwin

package main

import "errors"

func verifyUnixPeer(_ int, _ string) error {
	return errors.New("peer verification is supported only on macOS")
}
