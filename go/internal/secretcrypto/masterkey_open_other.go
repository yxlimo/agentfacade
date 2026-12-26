//go:build !unix

package secretcrypto

import "os"

// openMasterKeyReadOnly falls back to a plain open on platforms without
// O_NOFOLLOW or O_NONBLOCK, so the Lstat and descriptor checks in the
// caller remain the symlink and non-regular-file defense there
func openMasterKeyReadOnly(path string) (*os.File, error) {
	return os.Open(path)
}

// syncParentDir is a no-op without a portable directory fsync, because the
// file fsync in the caller still covers the key bytes themselves
func syncParentDir(dir string) error {
	return nil
}
