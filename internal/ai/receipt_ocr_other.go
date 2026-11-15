//go:build !windows

package ai

import "fmt"

func extractReceiptTextOS(imagePath string) (string, error) {
	return "", fmt.Errorf("local WinRT OCR is not supported on this OS")
}

