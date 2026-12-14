//go:build linux || darwin

package main

import "net"

func dialShellRelay(path string) (net.Conn, error) {
	return net.DialTimeout("unix", path, relayDeadline)
}

func runSSHClientShim() {}
