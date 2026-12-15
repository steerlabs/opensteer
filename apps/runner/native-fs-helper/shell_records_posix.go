//go:build linux || darwin

package main

import (
	"errors"
	"os"
	"time"

	"golang.org/x/sys/unix"
)

func shellRecordFile() *os.File        { return os.NewFile(3, "opensteer-shell-records") }
func prepareShellRecords(fd int) error { return unix.SetNonblock(fd, true) }

func (emitter *shellRecordEmitter) writeRecord(content []byte, lifecycle bool) error {
	written := 0
	for written < len(content) {
		count, err := unix.Write(emitter.fd, content[written:])
		if count > 0 {
			written += count
		}
		if err == nil {
			if count == 0 {
				if !lifecycle && written == 0 {
					return errShellRecordDropped
				}
				time.Sleep(2 * time.Millisecond)
			}
			continue
		}
		if errors.Is(err, unix.EINTR) {
			continue
		}
		if errors.Is(err, unix.EAGAIN) || errors.Is(err, unix.EWOULDBLOCK) {
			if !lifecycle && written == 0 {
				return errShellRecordDropped
			}
			time.Sleep(2 * time.Millisecond)
			continue
		}
		return err
	}
	return nil
}
