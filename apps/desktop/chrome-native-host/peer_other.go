//go:build !darwin && !linux && !windows

package main

import (
	"errors"
	"net"
)

func verifyUnixPeer(_ int, _ string) error {
	return errors.New("peer verification is not supported on this platform")
}

func verifyCaller() error {
	return errors.New("caller verification is not supported on this platform")
}

func verifySocketServer(_ net.Conn) error {
	return errors.New("socket server verification is not supported on this platform")
}
