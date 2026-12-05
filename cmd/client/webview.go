//go:build windows

package main

import (
	"log"
	"strings"

	"github.com/jchv/go-webview2/webviewloader"
)

const webView2DownloadURL = "https://go.microsoft.com/fwlink/p/?LinkId=2124703"

func detectWebView2Runtime() (string, bool) {
	version, err := webviewloader.GetInstalledVersion()
	if err != nil {
		log.Printf("[RMS] WebView2 runtime detection failed: %v", err)
		return "", false
	}
	return strings.TrimSpace(version), true
}

func webView2MissingTitle() string {
	return "RMS Client - WebView2 Runtime Required"
}

func webView2MissingMessage() string {
	return "Microsoft Edge WebView2 Runtime is not installed on this terminal.\n\n" +
		"Install the Microsoft Edge WebView2 Evergreen Runtime, then start RMS Client again.\n\n" +
		webView2DownloadURL + "\n\n" +
		"If your administrator manages this terminal, ask them to install the runtime."
}
