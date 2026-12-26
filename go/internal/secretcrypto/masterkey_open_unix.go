//go:build unix

package secretcrypto

import (
	"os"
	"syscall"
)

// openMasterKeyReadOnly opens the key file without following symlinks and
// without blocking, because O_NOFOLLOW closes the swap race between the
// Lstat check and the open while O_NONBLOCK keeps a FIFO that replaced the
// file from hanging the open before the descriptor check can reject it
func openMasterKeyReadOnly(path string) (*os.File, error) {
	return os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
}

// syncParentDir fsyncs the directory holding the key file so the new
// directory entry itself survives a crash, because file fsync alone leaves
// the entry durability to the filesystem journal
func syncParentDir(dir string) error {
	handle, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer func() { _ = handle.Close() }()
	return handle.Sync()
}
