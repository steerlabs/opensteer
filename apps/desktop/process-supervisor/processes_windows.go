//go:build windows

package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

// What `processes [<tree>]` prints: which start of which computer this is, and whether anything of
// a tree that ran on it still does. Its reader is apps/host/src/plugins/engine-process.ts, which
// asks before it holds a plugin's lost call for over. Whatever can't be told is an error here.
type processesAnswer struct {
	Namespace string `json:"namespace"`
	Running   bool   `json:"running"`
}

func printProcesses(arguments []string, stdout io.Writer, stderr io.Writer) int {
	answer, err := answerProcesses(arguments)
	if err == nil {
		err = json.NewEncoder(stdout).Encode(answer)
	}
	if err != nil {
		fmt.Fprintf(stderr, "opensteer-process-supervisor: processes are unknown: %v\n", err)
		return 1
	}
	return 0
}

func answerProcesses(arguments []string) (processesAnswer, error) {
	if len(arguments) > 1 {
		return processesAnswer{}, errors.New("expected one tree at most")
	}
	var tree []processIdentity
	if len(arguments) == 1 {
		parsed, err := parseTree(arguments[0])
		if err != nil {
			return processesAnswer{}, err
		}
		tree = parsed
	}
	listed, err := listProcesses()
	if err != nil {
		return processesAnswer{}, err
	}
	namespace, err := processNamespace(listed)
	if err != nil {
		return processesAnswer{}, err
	}
	return processesAnswer{Namespace: namespace, Running: treeRuns(tree, listed)}, nil
}

// A process for good: Windows gives its number to another once it ended, but never with its start,
// which is a time in units of 100 ns that a later change of the clock leaves as it is.
type processIdentity struct {
	id    uint32
	start int64
}

type listedProcess struct {
	processIdentity
	parent uint32
}

// listProcesses asks for all at once, which needs no right to any of them. One that has ended is not
// on the list, also while somebody holds a handle to it.
func listProcesses() ([]listedProcess, error) {
	size := uint32(1 << 20)
	for range 8 {
		buffer := make([]uint64, size/8)
		var needed uint32
		err := windows.NtQuerySystemInformation(
			windows.SystemProcessInformation, unsafe.Pointer(&buffer[0]), size, &needed,
		)
		if errors.Is(err, windows.STATUS_INFO_LENGTH_MISMATCH) {
			// More may start until it is asked again.
			size = (max(needed, size) + 1<<18) &^ 7
			continue
		}
		if err != nil {
			return nil, err
		}
		var listed []listedProcess
		for at := uintptr(0); ; {
			entry := (*windows.SYSTEM_PROCESS_INFORMATION)(unsafe.Add(unsafe.Pointer(&buffer[0]), at))
			listed = append(listed, listedProcess{
				processIdentity: processIdentity{id: uint32(entry.UniqueProcessID), start: entry.CreateTime},
				parent:          uint32(entry.InheritedFromUniqueProcessID),
			})
			if entry.NextEntryOffset == 0 {
				return listed, nil
			}
			at += uintptr(entry.NextEntryOffset)
		}
	}
	return nil, errors.New("the list of processes kept growing")
}

// The System process, whose start is that of Windows itself.
const systemProcessID = 4

// processNamespace is one start of Windows on one computer: a tree is looked for only where it ran.
func processNamespace(listed []listedProcess) (string, error) {
	var started int64
	for _, process := range listed {
		if process.id == systemProcessID {
			started = process.start
		}
	}
	if started == 0 {
		return "", errors.New("the start of Windows is unknown")
	}
	key, err := registry.OpenKey(
		registry.LOCAL_MACHINE, `SOFTWARE\Microsoft\Cryptography`, registry.QUERY_VALUE|registry.WOW64_64KEY,
	)
	if err != nil {
		return "", err
	}
	defer key.Close()
	computer, _, err := key.GetStringValue("MachineGuid")
	if err != nil {
		return "", err
	}
	digest := sha256.Sum256(fmt.Appendf(nil, "%s %d", computer, started))
	return hex.EncodeToString(digest[:]), nil
}

// treeRuns tells whether one of these processes runs, or a child of one, as a process group does
// elsewhere: a child may outlive its parent for a moment even though its Job has ended. Direct
// children are enough: beside the engine only its workerd carries out a plugin's call, and below
// workerd there is just the console host Windows gives it. Nothing deeper could go on either: it may
// still be listed, but runs no more code once Windows ended the Job with its supervisor.
func treeRuns(tree []processIdentity, listed []listedProcess) bool {
	holders := make(map[uint32]int64, len(listed))
	for _, process := range listed {
		holders[process.id] = process.start
	}
	for _, member := range tree {
		holder, held := holders[member.id]
		if held && holder == member.start {
			return true
		}
		for _, process := range listed {
			// A child names its parent by number alone. One older than the member is an earlier
			// holder's, and one no older than the present holder is that one's.
			if process.parent == member.id && process.start >= member.start &&
				(!held || process.start < holder) {
				return true
			}
		}
	}
	return false
}

// treeOf is the supervisor with its target, which it still holds, so neither number can be another's.
// Empty when it can't be told: whoever asks later then learns nothing, and never that it has ended.
func treeOf(target int) string {
	listed, err := listProcesses()
	if err != nil {
		return ""
	}
	var members []string
	for _, id := range []uint32{uint32(os.Getpid()), uint32(target)} {
		for _, process := range listed {
			if process.id == id {
				members = append(members, fmt.Sprintf("%d@%d", process.id, process.start))
			}
		}
	}
	if len(members) != 2 {
		return ""
	}
	return strings.Join(members, ",")
}

func parseTree(text string) ([]processIdentity, error) {
	var tree []processIdentity
	for _, member := range strings.Split(text, ",") {
		id, start, _ := strings.Cut(member, "@")
		number, idError := strconv.ParseUint(id, 10, 32)
		time, startError := strconv.ParseInt(start, 10, 64)
		if err := errors.Join(idError, startError); err != nil {
			return nil, err
		}
		tree = append(tree, processIdentity{id: uint32(number), start: time})
	}
	return tree, nil
}
