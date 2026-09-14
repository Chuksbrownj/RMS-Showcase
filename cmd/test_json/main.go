package main

import (
	"encoding/json"
	"fmt"
	"strings"
)

func extractJSON(out []byte) ([]byte, error) {
	lines := strings.Split(string(out), "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		line := strings.TrimSpace(lines[i])
		if strings.HasPrefix(line, "{") && strings.HasSuffix(line, "}") {
			return []byte(line), nil
		}
	}
	return nil, fmt.Errorf("no JSON object found")
}

func main() {
	out := `Check sum data is true!sum=8932, buf[val]=8932
{"event":"enrolled","name":"Ayo","template_base64":"abc","timestamp":"123"}
Check sum data is true!sum=-24, buf[val]=-24`

	b, err := extractJSON([]byte(out))
	fmt.Printf("Extracted bytes: %q\nError: %v\n", b, err)
	
	var ev map[string]any
	err = json.Unmarshal(b, &ev)
	fmt.Printf("Unmarshal err: %v\n", err)
}
