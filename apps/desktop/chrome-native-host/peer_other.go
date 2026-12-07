//go:build !darwin

package main

import (
	"errors"
	"net"
)

func verifyUnixPeer(_ int, _ string) error {
	return errors.New("peer verification is supported only on macOS")
}

func verifyCaller() error {
	return errors.New("caller verification is supported only on macOS")
}

func verifySocketServer(_ net.Conn) error {
	return errors.New("socket server verification is supported only on macOS")
}
