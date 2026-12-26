//go:build darwin || linux

package main

import "io"

// Here the owner and the mode of a folder say who can change it, and any program reads them.
func printFolderAccess(_ []string, _ io.Writer, _ io.Writer) int {
	return 64
}
