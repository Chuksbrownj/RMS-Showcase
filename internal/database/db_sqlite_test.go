package database

import (
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/officialmsc/rms/internal/models"
	"github.com/stretchr/testify/assert"
)

func TestHasCompletedShiftToday(t *testing.T) {
	db, _ := Open("file::memory:?cache=shared", "")

	staffID := "test_staff_1"
	
	// Create a shift for today
	now := time.Now()
	shift := &models.Shift{
		ID:             uuid.NewString(),
		StaffID:        staffID,
		ClockInTime:    now,
		Status:         models.ShiftStatusOpen,
		LatenessMins:   0,
		IsLate:         false,
		ShiftLabel:     "Morning",
		ScheduledStart: "09:00",
		ScheduledEnd:   "17:00",
	}

	err := db.CreateShift(shift)
	assert.NoError(t, err)

	// Check before clock out
	completed, err := db.HasCompletedShiftToday(staffID)
	assert.NoError(t, err)
	assert.False(t, completed, "Should be false before clock out")

	// Clock out
	err = db.CloseShift(shift.ID, now.Add(4*time.Hour), 0, false)
	assert.NoError(t, err)

	// Check after clock out
	completed, err = db.HasCompletedShiftToday(staffID)
	assert.NoError(t, err)
	assert.True(t, completed, "Should be true after clock out")
}
