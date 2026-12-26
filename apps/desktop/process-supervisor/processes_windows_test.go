//go:build windows

package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"testing"

	"golang.org/x/sys/windows"
)

func processesAnswerFor(t *testing.T, arguments ...string) processesAnswer {
	t.Helper()
	var stdout, stderr bytes.Buffer
	if code := run(append([]string{processesCommand}, arguments...), nil, &stdout, &stderr); code != 0 {
		t.Fatalf("processes exited with %d: %s", code, stderr.String())
	}
	var answer processesAnswer
	if err := json.Unmarshal(stdout.Bytes(), &answer); err != nil {
		t.Fatal(err)
	}
	return answer
}

func TestProcessesNamesThisStartOfWindowsTheSameEachTime(t *testing.T) {
	first, second := processesAnswerFor(t), processesAnswerFor(t)
	if first != second || len(first.Namespace) != 64 || first.Running {
		t.Fatalf("unexpected answers: %#v, %#v", first, second)
	}
	listed, err := listProcesses()
	if err != nil {
		t.Fatal(err)
	}
	// Another start of Windows is another namespace.
	for index := range listed {
		if listed[index].id == systemProcessID {
			listed[index].start++
		}
	}
	if later, err := processNamespace(listed); err != nil || later == first.Namespace {
		t.Fatalf("the next start is the same as this one: %v", err)
	}
	if _, err := processNamespace(nil); err == nil {
		t.Fatal("a namespace was made up without the start of Windows")
	}
}

func TestProcessesTellAProcessFromTheNextOneWithItsNumber(t *testing.T) {
	child := exec.Command("cmd.exe", "/d", "/c", "pause")
	stdin, err := child.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := child.Start(); err != nil {
		t.Fatal(err)
	}
	// Held, so its number is nobody else's until the test ends.
	handle, err := windows.OpenProcess(windows.SYNCHRONIZE, false, uint32(child.Process.Pid))
	if err != nil {
		t.Fatal(err)
	}
	defer windows.CloseHandle(handle)
	tree := treeOf(child.Process.Pid)
	own, target, found := strings.Cut(tree, ",")
	if !found || !strings.HasPrefix(own, fmt.Sprintf("%d@", os.Getpid())) {
		t.Fatalf("unexpected tree: %q", tree)
	}
	if !processesAnswerFor(t, tree).Running || !processesAnswerFor(t, target).Running {
		t.Fatal("a running process is held for gone")
	}
	id, _, _ := strings.Cut(target, "@")
	if processesAnswerFor(t, id+"@1").Running {
		t.Fatal("another process with the number is held for the one before it")
	}
	_ = stdin.Close()
	_ = child.Process.Kill()
	_ = child.Wait()
	if processesAnswerFor(t, target).Running {
		t.Fatal("an ended process is held for running")
	}
	// Its owner still runs, and so does the tree of the two.
	if !processesAnswerFor(t, tree).Running {
		t.Fatal("a tree is gone while its supervisor runs")
	}
}

func TestATreeRunsWhileAChildOfItDoes(t *testing.T) {
	tree := []processIdentity{{id: 100, start: 1000}, {id: 200, start: 1010}}
	child := func(parent uint32, start int64) listedProcess {
		return listedProcess{processIdentity: processIdentity{id: 300, start: start}, parent: parent}
	}
	next := listedProcess{processIdentity: processIdentity{id: 200, start: 5000}, parent: 4}
	for _, test := range []struct {
		name   string
		listed []listedProcess
		runs   bool
	}{
		{"nothing is left", nil, false},
		{"the engine is gone and its child is not", []listedProcess{child(200, 1020)}, true},
		{"the number was another's before", []listedProcess{child(200, 900)}, false},
		{"the number is another's now", []listedProcess{next}, false},
		{"that one has a child of its own", []listedProcess{next, child(200, 5010)}, false},
		{"that one runs beside a child of the engine", []listedProcess{next, child(200, 1020)}, true},
	} {
		if runs := treeRuns(tree, test.listed); runs != test.runs {
			t.Errorf("%s: %v", test.name, runs)
		}
	}
}

func TestProcessesSayNothingOfATreeTheyCannotRead(t *testing.T) {
	for _, arguments := range [][]string{{""}, {"12"}, {"12@x"}, {"-1@5"}, {"1@2,"}, {"1@2", "3@4"}} {
		var stdout, stderr bytes.Buffer
		if code := run(append([]string{processesCommand}, arguments...), nil, &stdout, &stderr); code != 1 || stdout.Len() > 0 {
			t.Errorf("%q: exit %d, %q", arguments, code, stdout.String())
		}
	}
}
