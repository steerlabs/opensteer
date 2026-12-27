package main

import (
	"errors"
	"os"
	"strconv"
	"syscall"

	"golang.org/x/sys/unix"
)

func cloneReplyFile(src, dst *os.File) error {
	return unix.IoctlFileClone(int(dst.Fd()), int(src.Fd()))
}
func replyChange(info os.FileInfo) int64 { return info.Sys().(*syscall.Stat_t).Ctim.Nano() }

func cloneDirectory(_, _ int, _ string) error { return errors.ErrUnsupported }
func publishReply(from int, name string, to int, dest string) error {
	return unix.Renameat2(from, name, to, dest, unix.RENAME_NOREPLACE)
}

func birthTimeAt(parent int, name string) int64 {
	var st unix.Statx_t
	if unix.Statx(parent, name, unix.AT_SYMLINK_NOFOLLOW, unix.STATX_BTIME, &st) != nil {
		return 0
	}
	return st.Btime.Sec*1e9 + int64(st.Btime.Nsec)
}

func makeReplyReadable(parent int, name string) error {
	fd, err := strictOpenAt(parent, name, unix.O_PATH|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return err
	}
	defer unix.Close(fd)
	return unix.Chmod("/proc/self/fd/"+strconv.Itoa(fd), 0700)
}
