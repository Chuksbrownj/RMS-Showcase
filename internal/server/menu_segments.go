package server

import "github.com/officialmsc/rms/internal/models"

// ClassifyDishSegment delegates to the shared dish segment classifier in models.
func ClassifyDishSegment(name, entity, group string) string {
	return models.ClassifyDishSegment(name, entity, group)
}

// ResolveDishSegment returns the staff-selected menu section when provided,
// otherwise falling back to automatic classification.
func ResolveDishSegment(name, entity, group, explicit string) string {
	return models.ResolveDishSegment(name, entity, group, explicit)
}
