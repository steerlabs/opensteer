package main

import (
	"errors"
	"os"
	"syscall"
	"unsafe"
)

func cloneReplyFile(_, _ *os.File) error { return errors.ErrUnsupported }
func replyChange(info os.FileInfo) int64 { return info.Sys().(*syscall.Stat_t).Ctimespec.Nano() }

// sys/attr.h. ATTR_CMNEXT_PRIVATESIZE excludes shared APFS blocks. Ask for
// returned attributes too: a filesystem without this attribute pays full cost.
func privateBytes(path string, allocated int64) int64 {
	if allocated == 0 {
		return 0
	}
	name, err := syscall.BytePtrFromString(path)
	if err != nil {
		return allocated
	}
	const private = 8
	attrs := [6]uint32{5, 0x80000000, 0, 0, 0, private}
	var result [4]uint64
	_, _, errno := syscall.Syscall6(syscall.SYS_GETATTRLIST, uintptr(unsafe.Pointer(name)),
		uintptr(unsafe.Pointer(&attrs)), uintptr(unsafe.Pointer(&result)), unsafe.Sizeof(result), 0x21, 0)
	if errno != 0 || result[2]>>32 != private {
		return allocated
	}
	return int64(result[3])
}
