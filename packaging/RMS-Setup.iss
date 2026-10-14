; ==========================================================
; Inno Setup Script for RMS POS System
; Builds a complete Windows Installer (RMS-POS-Setup-v1.0.exe)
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
SetupIconFile=..\frontend\favicon.ico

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

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked

[Files]
; Main Native Executable
Source: "..\release\RMS-POS-v1.0\{#MyAppExeName}"; DestDir: "{app}"; Flags: ignoreversion
; Configuration template if present
Source: "..\release\RMS-POS-v1.0\.env"; DestDir: "{app}"; Flags: ignoreversion onlyifdoesntexist; Permissions: users-modify
; Sidecars and assets (if present in release folder)
Source: "..\release\RMS-POS-v1.0\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs; Excludes: "{#MyAppExeName},.env"

[Icons]
Name: "{group}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"
Name: "{group}\RMS POS Remote Client"; Filename: "{app}\RMS-Client.exe"
Name: "{group}\{cm:UninstallProgram,{#MyAppName}}"; Filename: "{uninstallexe}"
Name: "{autodesktop}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; Tasks: desktopicon
Name: "{autodesktop}\RMS POS Remote Client"; Filename: "{app}\RMS-Client.exe"; Tasks: desktopicon

[Run]
Filename: "{app}\{#MyAppExeName}"; Description: "{cm:LaunchProgram,{#StringChange(MyAppName, '&', '&&')}}"; Flags: nowait postinstall skipifsilent
