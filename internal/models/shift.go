package models

import "time"

type ShiftStatus string

const (
	ShiftStatusOpen   ShiftStatus = "OPEN"
	ShiftStatusClosed ShiftStatus = "CLOSED"
)

type Shift struct {
	ID           string      `json:"id"`
	StaffID      string      `json:"staff_id"`
	ClockInTime  time.Time   `json:"clock_in_time"`
	ClockOutTime *time.Time  `json:"clock_out_time,omitempty"`
	Status       ShiftStatus `json:"status"`
}
