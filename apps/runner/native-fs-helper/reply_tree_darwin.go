package main

import (
	"errors"
	"os"
	"syscall"

	"golang.org/x/sys/unix"
)

func cloneReplyFile(_, _ *os.File) error { return errors.ErrUnsupported }
func replyChange(info os.FileInfo) int64 { return info.Sys().(*syscall.Stat_t).Ctimespec.Nano() }

func cloneDirectory(source, parent int, name string) error {
	return unix.Fclonefileat(source, parent, name, unix.CLONE_NOFOLLOW|unix.CLONE_NOOWNERCOPY)
}

func publishReply(from int, name string, to int, dest string) error {
	return unix.RenameatxNp(from, name, to, dest, unix.RENAME_EXCL)
}

func birthTimeAt(parent int, name string) int64 {
	var st unix.Stat_t
	if unix.Fstatat(parent, name, &st, unix.AT_SYMLINK_NOFOLLOW) != nil {
		return 0
	}
	return st.Btim.Nano()
}

func makeReplyReadable(parent int, name string) error {
	return unix.Fchmodat(parent, name, 0700, unix.AT_SYMLINK_NOFOLLOW)
}
