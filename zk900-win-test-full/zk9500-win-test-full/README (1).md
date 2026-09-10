# Running zk9500-attendance.exe on Windows

This is a standalone Windows tool that talks to the ZK9500 fingerprint
sensor. It does two things: **enroll** a fingerprint into a reusable
template, and **identify** a scan against a list of templates you
supply. It has no database of its own — every command prints one line
of JSON to stdout and exits.

## 1. Folder layout

Copy the whole project folder onto the Windows machine — don't pull
the `.exe` out on its own. It needs these files sitting next to it in
the same folder:

```
zk9500-attendance\
├── zk9500-attendance.exe
├── libzkfp.dll
├── ZKFPCap.dll
├── fpslib.dll
├── zkfpslibLow.dll
├── fppswsk12.dll
├── libiomp5md.dll
├── libusb0.dll
└── ZKFPSensors\
    ├── libzklibcap.dll
    ├── libzkfpmodulecap.dll
    ├── libsilkidcap.dll
    └── libidfprcap.dll
```

If any of these are missing or in a different folder, the tool will
fail to load the sensor driver.

## 2. Before you run it

- Plug in the ZK9500 and make sure Windows recognizes it (check Device
  Manager if unsure).
- Close any other program that might have the sensor open — ZKTeco's
  own demo app, a second instance of this tool, etc. Only one process
  can hold the device at a time.

## 3. Running it

Open Command Prompt or PowerShell, `cd` into the folder, then:

### Enroll a fingerprint

```
zk9500-attendance.exe enroll "Chidi"
```

The name is optional — it's just echoed back in the result, nothing is
validated against it. You'll be prompted (on screen) to scan the same
finger **3 times** — that's ZKTeco's own required enrollment pattern,
not something this tool made up, and it produces a more reliable
template than a single scan.

On success, one line of JSON prints to stdout:

```json
{"event":"enrolled","name":"Chidi","template_base64":"AbCdEf...","timestamp":"2026-09-09T21:30:00+00:00"}
```

Save `template_base64` in your own app's staff records — that string
**is** the enrolled fingerprint. There's nothing else to keep track of.

### Identify a scan

```
zk9500-attendance.exe identify templates.json
```

or pipe JSON in directly instead of writing a file:

```
some-command | zk9500-attendance.exe identify -
```

`templates.json` is a JSON array — one entry per person you want to
check the scan against:

```json
[
  { "id": 1, "name": "Chidi", "template_base64": "AbCdEf..." },
  { "id": 2, "name": "Amaka", "template_base64": "XyZ123..." }
]
```

- `id` can be any whole number — it's only used to tell people apart
  for this one run, and gets echoed back so you can map the result to
  your own records.
- `template_base64` is exactly what `enroll` printed for that person.

Build this list fresh from your own data before every call — the tool
remembers nothing between runs.

The tool loads everyone's template, then waits for one new scan.

**On a match:**
```json
{"event":"identified","id":1,"name":"Chidi","score":92,"timestamp":"2026-09-09T21:30:00+00:00"}
```
Exit code `0`.

**On no match:**
```json
{"event":"no_match","id":null,"name":null,"score":null,"timestamp":"2026-09-09T21:30:00+00:00"}
```
Exit code `1` — check the exit code if you need to tell "ran fine but
nobody matched" apart from "matched."

## 4. Calling it from your own app

1. Spawn `zk9500-attendance.exe` as a child process with the right
   arguments.
2. Capture **stdout** — that's the one line of JSON. Ignore stderr for
   parsing (it's just progress messages like "place finger on
   sensor"); log it if useful for debugging.
3. Parse the stdout line as JSON.
4. Check the exit code to tell success apart from failure/no-match,
   rather than relying on JSON shape alone.

## 5. Troubleshooting

| Message / symptom | Likely cause |
|---|---|
| `Could not load libzkfp.dll` | The `.exe` isn't sitting next to the DLLs — check the folder layout above. |
| `ZKFPM_OpenDevice(0) returned NULL` | Sensor isn't plugged in, or another process already has it open. |
| `Timed out waiting for a fingerprint` | No finger was placed in time — just retry. |
| `Invalid templates JSON` | Check the input array uses exactly `id`, `name`, `template_base64` and is valid JSON. |
| Exit code `1` with `"event":"no_match"` | Working as intended — the scanned finger didn't match anyone in the list you supplied. |
