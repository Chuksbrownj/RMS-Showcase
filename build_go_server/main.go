package main

import (
	"fmt"
	"os"
	"os/exec"
)

func main() {
	cmd := exec.Command("go", "build", "-o", "server_fixed.exe", "./cmd/server")
	cmd.Dir = "C:\\Users\\HP Zbook Studio\\Projects\\rms-system\\internal"
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	if err := cmd.Run(); err != nil {
		fmt.Fprintf(os.Stderr, "build failed: %v\n", err)
		os.Exit(1)
	}
	fmt.Println("build succeeded")
}
