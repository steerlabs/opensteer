//go:build !windows

package main

import "net"

func dialDesktop(path string) (net.Conn, error) {
	return net.DialTimeout("unix", path, dialTimeout)
}

func verifyPeer(expected string) error { return verifyUnixPeer(3, expected) }
