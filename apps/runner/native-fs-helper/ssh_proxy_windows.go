package main

import (
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/Microsoft/go-winio"
)

func dialShellRelay(name string) (net.Conn, error) {
	if !strings.HasPrefix(name, "opensteer-shell-") || strings.ContainsAny(name, `/\:`) {
		return nil, errors.New("invalid shell relay name")
	}
	timeout := relayDeadline
	return winio.DialPipe(`\\.\pipe\`+name, &timeout)
}

func runSSHClientShim() {
	// argv[0] may be just "ssh" when a caller relied on PATHEXT.
	executable, err := os.Executable()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(255)
	}
	name := strings.ToLower(filepath.Base(executable))
	switch name {
	case "ssh.exe", "sftp.exe", "scp.exe":
		os.Exit(runSSHClient(executable, name, os.Args[1:]))
	}
}

// On Windows, each shim is a copy of this helper beside the generated
// configuration. Launch OpenSSH directly so argv never passes through cmd.
func runSSHClient(executable, name string, args []string) int {
	launch := filepath.Dir(filepath.Dir(executable))
	binary, err := os.ReadFile(filepath.Join(launch, name+".path"))
	if err != nil || !filepath.IsAbs(string(binary)) || !strings.EqualFold(filepath.Base(string(binary)), name) {
		fmt.Fprintln(os.Stderr, "OpenSSH client path is invalid.")
		return 255
	}
	cmd := exec.Command(string(binary), append([]string{"-F", filepath.Join(launch, "ssh_config")}, args...)...)
	cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
	if err := cmd.Run(); err != nil {
		if exit, ok := err.(*exec.ExitError); ok {
			return exit.ExitCode()
		}
		fmt.Fprintln(os.Stderr, err)
		return 255
	}
	return 0
}
