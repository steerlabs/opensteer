package main

import (
	"os"
	"syscall"
	"unsafe"

	"golang.org/x/sys/unix"
)

func cloneReplyFile(src, dst *os.File) error {
	return unix.IoctlFileClone(int(dst.Fd()), int(src.Fd()))
}
func replyChange(info os.FileInfo) int64 { return info.Sys().(*syscall.Stat_t).Ctim.Nano() }

// linux/fiemap.h. If a filesystem can't report shared extents, charge all
// allocated blocks, including unwritten extents. Never infer sharing from size.
func privateBytes(path string, allocated int64) int64 {
	if allocated == 0 {
		return 0
	}
	fd, err := unix.Open(path, unix.O_RDONLY|unix.O_CLOEXEC|unix.O_NOFOLLOW|unix.O_NONBLOCK, 0)
	if err != nil {
		return allocated
	}
	defer unix.Close(fd)
	const getMap = 0xc020660b // FS_IOC_FIEMAP
	const shared = 0x2000     // FIEMAP_EXTENT_SHARED
	const last = 1
	type extent struct {
		Logical, Physical, Length uint64
		_                         [2]uint64
		Flags                     uint32
		_                         [3]uint32
	}
	var m struct {
		Start, Length                  uint64
		Flags, Mapped, Count, Reserved uint32
		Extents                        [32]extent
	}
	m.Count = uint32(len(m.Extents))
	for {
		m.Length = ^m.Start
		_, _, errno := unix.Syscall(unix.SYS_IOCTL, uintptr(fd), getMap, uintptr(unsafe.Pointer(&m)))
		if errno != 0 || m.Mapped == 0 || m.Mapped > m.Count {
			break
		}
		for _, e := range m.Extents[:m.Mapped] {
			if e.Flags&shared != 0 {
				allocated -= int64(e.Length)
			}
		}
		end := m.Extents[m.Mapped-1]
		if end.Flags&last != 0 || end.Logical+end.Length <= m.Start {
			break
		}
		m.Start = end.Logical + end.Length
	}
	return max(0, allocated)
}
