//go:build linux || darwin

package main

import (
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path"
	"strings"
	"syscall"
	"time"
)

var shellStopSignals = []os.Signal{syscall.SIGTERM, syscall.SIGUSR1}

func validShellSharePath(value string) bool {
	return value != "/" && path.IsAbs(value) && path.Clean(value) == value && !strings.Contains(value, "//")
}

func shellWirePath(value string) string           { return value }
func shellComponentEqual(left, right string) bool { return left == right }

type shellContainment struct{}

func prepareShellCommand(home, command string, stdout, stderr io.Writer) (shellStart, error) {
	shell := os.Getenv("SHELL")
	if shell == "" {
		return nil, errors.New("Opensteer cannot run commands because SHELL is not set.")
	}
	info, err := os.Stat(shell)
	if err != nil || info.IsDir() || info.Mode()&0111 == 0 {
		return nil, fmt.Errorf("Opensteer cannot run commands because SHELL %q is not executable.", shell)
	}
	cmd := exec.Command(shell, "-c", command)
	cmd.Dir = home
	cmd.Env = filteredShellEnvironment()
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	return func(process *trackedShellProcess) (io.WriteCloser, error) {
		stdin, err := cmd.StdinPipe()
		if err != nil {
			return nil, fmt.Errorf("Opensteer could not prepare the command: %w", err)
		}
		cmd.Stdout, cmd.Stderr = stdout, stderr
		if err := cmd.Start(); err != nil {
			_ = stdin.Close()
			return nil, fmt.Errorf("Opensteer could not start the command: %w", err)
		}
		process.pgid = cmd.Process.Pid
		process.wait = func() (uint32, string) { return shellExitResult(cmd.Wait()) }
		return stdin, nil
	}, nil
}

func terminateShellProcessGroup(process *trackedShellProcess) {
	_ = syscall.Kill(-process.pgid, syscall.SIGTERM)
	timer := time.NewTimer(processKillDelay)
	defer timer.Stop()
	select {
	case <-process.done:
		terminateRemainingShellGroup(process)
	case <-timer.C:
		_ = syscall.Kill(-process.pgid, syscall.SIGKILL)
	}
}

func terminateRemainingShellGroup(process *trackedShellProcess) {
	processGroupID := process.pgid
	if err := syscall.Kill(-processGroupID, 0); err != nil {
		return
	}
	_ = syscall.Kill(-processGroupID, syscall.SIGTERM)
	deadline := time.Now().Add(processKillDelay)
	for time.Now().Before(deadline) {
		if err := syscall.Kill(-processGroupID, 0); errors.Is(err, syscall.ESRCH) {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	_ = syscall.Kill(-processGroupID, syscall.SIGKILL)
}

func shellExitResult(err error) (uint32, string) {
	if err == nil {
		return 0, ""
	}
	if exit, ok := err.(*exec.ExitError); ok {
		if status, ok := exit.Sys().(syscall.WaitStatus); ok {
			if status.Signaled() {
				return 0, shellSignalName(status.Signal())
			}
			return uint32(status.ExitStatus()), ""
		}
	}
	return 255, ""
}

func shellSignalName(signal syscall.Signal) string {
	names := map[syscall.Signal]string{
		syscall.SIGHUP: "HUP", syscall.SIGINT: "INT", syscall.SIGQUIT: "QUIT", syscall.SIGILL: "ILL",
		syscall.SIGABRT: "ABRT", syscall.SIGFPE: "FPE", syscall.SIGKILL: "KILL", syscall.SIGSEGV: "SEGV",
		syscall.SIGPIPE: "PIPE", syscall.SIGALRM: "ALRM", syscall.SIGTERM: "TERM", syscall.SIGUSR1: "USR1",
		syscall.SIGUSR2: "USR2",
	}
	if name := names[signal]; name != "" {
		return name
	}
	return strings.TrimPrefix(strings.ToUpper(signal.String()), "SIG")
}
