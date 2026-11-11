; ==========================================================
; Inno Setup Script for RMS POS System Suite
; Builds a complete Windows Installer with component selection
; (Main Station, Silent Standalone, Remote Client, Android APK)
; ==========================================================

#define MyAppName "RMS POS System"
#define MyAppVersion "1.0.0"
#define MyAppPublisher "RMS"
#define MyAppExeName "RMS-NATIVE.exe"

[Setup]
; App Identity
AppId={{D37F624C-8A95-46B9-B37D-962E3BCF6F81}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppPublisher={#MyAppPublisher}
DefaultDirName={autopf}\{#MyAppName}
DefaultGroupName={#MyAppName}
UninstallDisplayIcon={app}\{#MyAppExeName}
SetupIconFile=..\winres\APP_0000.ico

; Output Settings
OutputDir=..\release
OutputBaseFilename=RMS-POS-Setup-v1.0
Compression=lzma2/ultra64
SolidCompression=yes
WizardStyle=modern

; Permissions and Architecture
PrivilegesRequired=admin
ArchitecturesInstallIn64BitMode=x64compatible
CloseApplications=yes
RestartApplications=no

[Types]
Name: "full"; Description: "Full Suite (Main Station + Remote Client + Android Tablet Package)"
Name: "main_station"; Description: "Main Station Only (Central Server & Cashier EPOS)"
Name: "client_only"; Description: "Remote Client Terminal Only (Bar / Register 2 EPOS)"
Name: "custom"; Description: "Custom Installation"; Flags: iscustom

[Components]
Name: "main_station"; Description: "RMS Main Station (Server + POS with Live Terminal Window)"; Types: full main_station; Flags: checkablealone
Name: "standalone"; Description: "RMS Standalone (Server + POS in Silent Background Mode)"; Types: full main_station; Flags: checkablealone
Name: "client"; Description: "RMS Remote Register Client (Connects to Main Station via Network/Tunnel)"; Types: full client_only; Flags: checkablealone
Name: "apk"; Description: "RMS Android POS Tablet Package (APK for Waiter Handhelds)"; Types: full; Flags: checkablealone

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"
Name: "desktopicon\main"; Description: "Main Station Desktop Shortcut"; Components: main_station; Flags: checkedonce
Name: "desktopicon\standalone"; Description: "Standalone Station Desktop Shortcut"; Components: standalone; Flags: unchecked
Name: "desktopicon\client"; Description: "Remote Client Desktop Shortcut"; Components: client; Flags: checkedonce
Name: "desktopicon\apk"; Description: "Place Android Tablet APK on Desktop for easy copying"; Components: apk; Flags: checkedonce
Name: "autostart"; Description: "Automatically launch RMS Main Station when Windows turns on"; Components: main_station standalone; Flags: unchecked

[Files]
; Main Station (Console)
Source: "..\bin\RMS-NATIVE.exe"; DestDir: "{app}"; Components: main_station; Flags: ignoreversion
; Main Station (Silent Standalone)
Source: "..\bin\rms-native-standalone.exe"; DestDir: "{app}"; Components: standalone; Flags: ignoreversion
; Remote Client
Source: "..\bin\RMS-Client.exe"; DestDir: "{app}"; Components: client; Flags: ignoreversion
; Dedicated Server
Source: "..\bin\rms-server.exe"; DestDir: "{app}"; Components: main_station standalone; Flags: ignoreversion
; Android APK
Source: "..\bin\RMS-POS-Android.apk"; DestDir: "{app}"; Components: apk; Flags: ignoreversion
; Configuration template (.env)
Source: "..\bin\.env"; DestDir: "{app}"; Flags: ignoreversion onlyifdoesntexist; Permissions: users-modify
; Helper display drivers and utilities
Source: "..\bin\xprinter.exe"; DestDir: "{app}"; Flags: ignoreversion skipifsourcedoesntexist
Source: "..\bin\cloudflared.exe"; DestDir: "{app}"; Flags: ignoreversion skipifsourcedoesntexist
; ZKTeco USB Fingerprint Driver & SDK Installer
Source: "..\bin\zk9500-driver\*"; DestDir: "{app}\zk9500-driver"; Flags: ignoreversion recursesubdirs createallsubdirs skipifsourcedoesntexist
Source: "..\bin\Install-ZKTeco-USB-Driver.bat"; DestDir: "{app}"; Flags: ignoreversion skipifsourcedoesntexist
; WhatsApp sidecar if present
Source: "..\bin\whatsapp_agent\*"; DestDir: "{app}\whatsapp_agent"; Components: main_station standalone; Flags: ignoreversion recursesubdirs createallsubdirs skipifsourcedoesntexist; Excludes: "*.log,*.log.*,*.deepseek-broken,auth_info_*"
Source: "..\bin\whatsapp-agent-desktop.exe"; DestDir: "{app}"; Components: main_station standalone; Flags: ignoreversion skipifsourcedoesntexist

[Icons]
; Start Menu Icons
Name: "{group}\RMS POS Main Station"; Filename: "{app}\RMS-NATIVE.exe"; Components: main_station
Name: "{group}\RMS POS Standalone"; Filename: "{app}\rms-native-standalone.exe"; Components: standalone
Name: "{group}\RMS POS Remote Client"; Filename: "{app}\RMS-Client.exe"; Components: client
Name: "{group}\{cm:UninstallProgram,{#MyAppName}}"; Filename: "{uninstallexe}"

; Desktop Icons
Name: "{autodesktop}\RMS POS Main Station"; Filename: "{app}\RMS-NATIVE.exe"; Tasks: desktopicon\main
Name: "{autodesktop}\RMS POS Standalone"; Filename: "{app}\rms-native-standalone.exe"; Tasks: desktopicon\standalone
Name: "{autodesktop}\RMS POS Remote Client"; Filename: "{app}\RMS-Client.exe"; Tasks: desktopicon\client
Name: "{autodesktop}\RMS-POS-Android.apk"; Filename: "{app}\RMS-POS-Android.apk"; Tasks: desktopicon\apk

; Auto-Start on Windows Boot (if task selected)
Name: "{commonstartup}\RMS POS Main Station"; Filename: "{app}\RMS-NATIVE.exe"; Tasks: autostart; Components: main_station
Name: "{commonstartup}\RMS POS Standalone"; Filename: "{app}\rms-native-standalone.exe"; Tasks: autostart; Components: standalone

[Run]
; Install signed ZKTeco USB Fingerprint Kernel Driver (libusb0.sys) and SDK runtime DLLs
Filename: "pnputil.exe"; Parameters: "/add-driver ""{app}\zk9500-driver\zkusbdevices.inf"" /install"; Flags: runhidden; StatusMsg: "Installing ZKTeco USB Fingerprint Driver..."
Filename: "{app}\Install-ZKTeco-USB-Driver.bat"; Parameters: "--silent"; Flags: runhidden; StatusMsg: "Configuring ZKTeco Biometric SDK Runtime..."
; Allow LAN clients/tablets to reach the server and its UDP discovery beacon
; without a Windows Firewall prompt. Rules are limited to private/domain
; networks; the RMS port is never opened on the public profile.
Filename: "netsh"; Parameters: "advfirewall firewall delete rule name=""RMS Main Station TCP"""; Flags: runhidden; Components: main_station or standalone
Filename: "netsh"; Parameters: "advfirewall firewall delete rule name=""RMS Discovery UDP"""; Flags: runhidden; Components: main_station or standalone
Filename: "netsh"; Parameters: "advfirewall firewall add rule name=""RMS Main Station TCP"" dir=in action=allow protocol=TCP localport=8080 profile=private,domain"; Flags: runhidden; Components: main_station or standalone
Filename: "netsh"; Parameters: "advfirewall firewall add rule name=""RMS Discovery UDP"" dir=in action=allow protocol=UDP localport=8089 profile=private,domain"; Flags: runhidden; Components: main_station or standalone
Filename: "{app}\RMS-NATIVE.exe"; Description: "Launch RMS Main Station now"; Flags: nowait postinstall skipifsilent; Components: main_station
Filename: "{app}\rms-native-standalone.exe"; Description: "Launch RMS Standalone now"; Flags: nowait postinstall skipifsilent unchecked; Components: standalone
Filename: "{app}\RMS-Client.exe"; Description: "Launch RMS Remote Client now"; Flags: nowait postinstall skipifsilent unchecked; Components: client

[UninstallRun]
Filename: "netsh"; Parameters: "advfirewall firewall delete rule name=""RMS Main Station TCP"""; Flags: runhidden; Components: main_station or standalone
Filename: "netsh"; Parameters: "advfirewall firewall delete rule name=""RMS Discovery UDP"""; Flags: runhidden; Components: main_station or standalone
