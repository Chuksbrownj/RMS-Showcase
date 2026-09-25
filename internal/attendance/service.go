package attendance

import (
	"fmt"
	"time"

	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/models"
)

type Service struct {
	db database.DB
}

func NewService(db database.DB) *Service {
	return &Service{db: db}
}

func (s *Service) ClockIn(userID string) (*models.Shift, error) {
	// Check idempotency
	activeShift, err := s.db.GetActiveShift(userID)
	if err != nil {
		return nil, fmt.Errorf("failed to check active shift: %w", err)
	}
	if activeShift != nil {
		return nil, fmt.Errorf("ALREADY_CLOCKED_IN")
	}

	shift := &models.Shift{
		ID:          fmt.Sprintf("shift_%d", time.Now().UnixNano()%10000000),
		StaffID:     userID,
		ClockInTime: time.Now(),
		Status:      models.ShiftStatusOpen,
	}

	if err := s.db.CreateShift(shift); err != nil {
		return nil, fmt.Errorf("failed to create shift: %w", err)
	}

	go s.db.RecordAuditLog(userID, "System", "SYSTEM", "CLOCK_IN", fmt.Sprintf(`{"module":"System [Staff]","target_entity":"Staff: %s","context":"Staff member clocked in"}`, userID), "LOW")

	return shift, nil
}

func (s *Service) ClockOut(userID string) error {
	activeShift, err := s.db.GetActiveShift(userID)
	if err != nil {
		return fmt.Errorf("failed to check active shift: %w", err)
	}
	if activeShift == nil {
		return fmt.Errorf("NOT_CLOCKED_IN")
	}

	if err := s.db.CloseShift(activeShift.ID, time.Now()); err != nil {
		return fmt.Errorf("failed to close shift: %w", err)
	}

	go s.db.RecordAuditLog(userID, "System", "SYSTEM", "CLOCK_OUT", fmt.Sprintf(`{"module":"System [Staff]","target_entity":"Staff: %s","context":"Staff member clocked out"}`, userID), "LOW")

	return nil
}
