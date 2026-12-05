//go:build windows

package tunnel

import (
	"log"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

func hiddenSysProcAttr() *syscall.SysProcAttr {
	return &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: 0x08000000, // CREATE_NO_WINDOW
	}
}

// winJob is a Windows Job Object configured with KILL_ON_JOB_CLOSE. Any child
// process attached to it is automatically terminated when server.exe exits —
// even on a hard kill — so an orphaned uj-peer-tunneling.exe can never hold
// the tunnel ports hostage after an abnormal shutdown.
type winJob struct {
	job windows.Handle
}

func newWinJob(parent *log.Logger) *winJob {
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		if parent != nil {
			parent.Printf("[TUNNEL] job object creation failed (%v) — orphan protection disabled", err)
		}
		return nil
	}

	info := windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION{
		BasicLimitInformation: windows.JOBOBJECT_BASIC_LIMIT_INFORMATION{
			LimitFlags: windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
		},
	}
	if _, err := windows.SetInformationJobObject(
		job,
		windows.JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&info)),
		uint32(unsafe.Sizeof(info)),
	); err != nil {
		if parent != nil {
			parent.Printf("[TUNNEL] job object config failed (%v) — orphan protection disabled", err)
		}
		_ = windows.CloseHandle(job)
		return nil
	}

	return &winJob{job: job}
}

// assign attaches a spawned child process to the job. It opens the process by
// PID because os.Process does not expose its handle portably.
func (j *winJob) assign(pid int) error {
	if j == nil || j.job == 0 || pid <= 0 {
		return nil
	}
	proc, err := windows.OpenProcess(
		windows.PROCESS_SET_QUOTA|windows.PROCESS_TERMINATE,
		false,
		uint32(pid),
	)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(proc)
	return windows.AssignProcessToJobObject(j.job, proc)
}

// close destroys the job. With KILL_ON_JOB_CLOSE set, closing the handle
// terminates every remaining attached process.
func (j *winJob) close() {
	if j != nil && j.job != 0 {
		_ = windows.CloseHandle(j.job)
		j.job = 0
	}
}
