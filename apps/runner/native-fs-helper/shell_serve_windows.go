package main

import (
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"unicode/utf16"
	"unsafe"

	"golang.org/x/sys/windows"
)

var shellStopSignals = []os.Signal{syscall.SIGTERM}

// Node exposes its fourth stdio stream as a CRT descriptor on Windows, not
// a Win32 handle. Reserve stderr for the helper's records on this platform.
// Command stderr travels over its SSH channel, never over this stream.
func shellRecordFile() *os.File     { return os.Stderr }
func prepareShellRecords(int) error { return nil }
func (emitter *shellRecordEmitter) writeRecord(content []byte, _ bool) error {
	_, err := emitter.file.Write(content)
	return err
}

type shellContainment struct {
	job   windows.Handle
	close sync.Once
}

func terminateShellProcessGroup(process *trackedShellProcess) {
	process.containment.close.Do(func() { closeNode(process.containment.job) })
}

func terminateRemainingShellGroup(process *trackedShellProcess) {
	terminateShellProcessGroup(process)
}

func windowsShellArgv(command string) ([]string, error) {
	system, err := windows.GetSystemDirectory()
	if err != nil {
		return nil, err
	}
	pwsh, _ := exec.LookPath("pwsh.exe")
	for _, executable := range []string{
		pwsh,
		filepath.Join(os.Getenv("ProgramFiles"), "PowerShell", "7", "pwsh.exe"),
		filepath.Join(system, "WindowsPowerShell", "v1.0", "powershell.exe"),
	} {
		if !filepath.IsAbs(executable) {
			continue
		}
		if info, err := os.Stat(executable); err == nil && info.Mode().IsRegular() {
			return []string{executable, "-NoProfile", "-NonInteractive", "-Command", command}, nil
		}
	}
	return []string{filepath.Join(system, "cmd.exe"), "/d", "/s", "/c", command}, nil
}

func windowsShellCommandLine(argv []string) string {
	// cmd /s strips one pair of outer quotes and interprets the remainder
	// itself. The C runtime's backslash escaping would change that command.
	if strings.EqualFold(filepath.Base(argv[0]), "cmd.exe") {
		return windows.ComposeCommandLine(argv[:len(argv)-1]) + " \"" + argv[len(argv)-1] + "\""
	}
	return windows.ComposeCommandLine(argv)
}

func prepareShellCommand(home, command string, stdout, stderr io.Writer) (shellStart, error) {
	argv, err := windowsShellArgv(command)
	if err != nil {
		return nil, err
	}
	return func(process *trackedShellProcess) (io.WriteCloser, error) {
		return startWindowsCommand(process, home, argv, stdout, stderr)
	}, nil
}

func startWindowsCommand(process *trackedShellProcess, home string, argv []string, stdout, stderr io.Writer) (io.WriteCloser, error) {
	if len(argv) == 0 || !filepath.IsAbs(argv[0]) {
		return nil, errors.New("shell executable must be absolute")
	}
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return nil, err
	}
	process.containment.job = job
	var child [3]*os.File
	var parent [3]*os.File
	started := false
	defer func() {
		for _, file := range child {
			if file != nil {
				_ = file.Close()
			}
		}
		if !started {
			terminateShellProcessGroup(process)
			for _, file := range parent {
				if file != nil {
					_ = file.Close()
				}
			}
		}
	}()
	var limits windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	limits.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | windows.JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION
	if _, err = windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation, uintptr(unsafe.Pointer(&limits)), uint32(unsafe.Sizeof(limits))); err != nil {
		return nil, err
	}
	var handles [3]windows.Handle
	for index := range child {
		read, write, err := os.Pipe()
		if err != nil {
			return nil, err
		}
		if index == 0 {
			child[index], parent[index] = read, write
		} else {
			child[index], parent[index] = write, read
		}
		handles[index] = windows.Handle(child[index].Fd())
		if err := windows.SetHandleInformation(handles[index], windows.HANDLE_FLAG_INHERIT, windows.HANDLE_FLAG_INHERIT); err != nil {
			return nil, err
		}
	}
	pi, err := createShellProcess(home, argv, job, handles)
	if err != nil {
		return nil, fmt.Errorf("Opensteer could not start the command: %w", err)
	}
	started = true
	closeNode(pi.Thread)
	process.pgid = int(pi.ProcessId)
	var outputs sync.WaitGroup
	for index, writer := range []io.Writer{stdout, stderr} {
		reader := parent[index+1]
		outputs.Go(func() {
			defer reader.Close()
			_, _ = io.Copy(writer, reader)
		})
	}
	process.wait = func() (uint32, string) {
		defer closeNode(pi.Process)
		var code uint32
		if event, err := windows.WaitForSingleObject(pi.Process, windows.INFINITE); err != nil || event != windows.WAIT_OBJECT_0 || windows.GetExitCodeProcess(pi.Process, &code) != nil {
			code = 255
		}
		// Descendants can hold stdout open after the shell exits. End the
		// job first, then drain the final bytes before sending exit-status.
		terminateShellProcessGroup(process)
		outputs.Wait()
		return min(code, 255), ""
	}
	return parent[0], nil
}

func createShellProcess(home string, argv []string, job windows.Handle, handles [3]windows.Handle) (windows.ProcessInformation, error) {
	var pi windows.ProcessInformation
	executable, err := windows.UTF16PtrFromString(argv[0])
	if err != nil {
		return pi, err
	}
	command, err := windows.UTF16PtrFromString(windowsShellCommandLine(argv))
	if err != nil {
		return pi, err
	}
	directory, err := windows.UTF16PtrFromString(home)
	if err != nil {
		return pi, err
	}
	environment := utf16.Encode([]rune(strings.Join(filteredShellEnvironment(), "\x00") + "\x00\x00"))
	attributes, err := windows.NewProcThreadAttributeList(2)
	if err != nil {
		return pi, err
	}
	defer attributes.Delete()
	// PROC_THREAD_ATTRIBUTE_JOB_LIST assigns the job inside CreateProcess.
	// No target code runs outside containment, even if the helper dies here.
	const procThreadAttributeJobList = 0x0002000d
	if err := attributes.Update(procThreadAttributeJobList, unsafe.Pointer(&job), unsafe.Sizeof(job)); err != nil {
		return pi, err
	}
	if err := attributes.Update(windows.PROC_THREAD_ATTRIBUTE_HANDLE_LIST, unsafe.Pointer(&handles[0]), unsafe.Sizeof(handles)); err != nil {
		return pi, err
	}
	var startup windows.StartupInfoEx
	startup.Cb = uint32(unsafe.Sizeof(startup))
	startup.ProcThreadAttributeList = attributes.List()
	startup.Flags = windows.STARTF_USESTDHANDLES | windows.STARTF_USESHOWWINDOW
	startup.ShowWindow = windows.SW_HIDE
	startup.StdInput, startup.StdOutput, startup.StdErr = handles[0], handles[1], handles[2]
	flags := uint32(windows.CREATE_NO_WINDOW | windows.EXTENDED_STARTUPINFO_PRESENT | windows.CREATE_UNICODE_ENVIRONMENT)
	err = windows.CreateProcess(executable, command, nil, nil, true, flags, &environment[0], directory, &startup.StartupInfo, &pi)
	return pi, err
}
