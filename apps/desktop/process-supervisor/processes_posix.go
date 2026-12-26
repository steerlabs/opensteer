//go:build darwin || linux

package main

import (
	"fmt"
	"io"
)

// Here a process group says whether anything of a tree still runs, and any program asks it.
func printProcesses(_ []string, _ io.Writer, stderr io.Writer) int {
	fmt.Fprintln(stderr, "opensteer-process-supervisor: the processes command is supported on Windows")
	return 64
}

func treeOf(_ int) string {
	return ""
}
