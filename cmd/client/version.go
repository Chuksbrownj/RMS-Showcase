package main

import "runtime"

var (
	appVersion  = "1.0.0"
	buildCommit = "dev"
	buildTime   = "unknown"
)

var (
	appDebug                     bool
	webView2RuntimeVersion       string
	webView2RuntimeCheckReliable bool
)

type buildInfo struct {
	Version   string `json:"version"`
	Commit    string `json:"commit"`
	BuildTime string `json:"build_time"`
	GoVersion string `json:"go_version"`
	OS        string `json:"os"`
	Arch      string `json:"arch"`
}

func currentBuildInfo() buildInfo {
	return buildInfo{
		Version:   appVersion,
		Commit:    buildCommit,
		BuildTime: buildTime,
		GoVersion: runtime.Version(),
		OS:        runtime.GOOS,
		Arch:      runtime.GOARCH,
	}
}

func versionLabel() string {
	if buildCommit == "" || buildCommit == "dev" {
		return appVersion
	}
	return appVersion + "+" + buildCommit
}
