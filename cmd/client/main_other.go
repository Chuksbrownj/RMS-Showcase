//go:build !windows

package main

import (
	"fmt"
	"os"
)

func main() {
	fmt.Fprintln(os.Stderr, "rms-client requires Windows (WebView2)")
	os.Exit(1)
}
