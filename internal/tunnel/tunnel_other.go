//go:build !windows

package tunnel

import (
	"log"
	"syscall"
)

func hiddenSysProcAttr() *syscall.SysProcAttr {
	return nil
}

// winJob is a no-op on non-Windows platforms (no orphan protection needed).
type winJob struct{}

func newWinJob(_ *log.Logger) *winJob { return &winJob{} }

func (j *winJob) assign(_ int) error { return nil }

func (j *winJob) close() {}
