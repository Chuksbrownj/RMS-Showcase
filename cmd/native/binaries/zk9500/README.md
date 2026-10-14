# zk9500-attendance.exe

A standalone Windows executable that talks to the ZK9500 fingerprint
sensor. It does two things only: **enroll** a fingerprint into a
reusable template, and **identify** a scan against a list of templates
you supply. It has no database of its own — your app owns all staff
data and history. Every command prints exactly one line of JSON to
stdout on completion.

## Requirements

- `zk9500-attendance.exe` must sit in the same folder as `libzkfp.dll`
  and its sibling files/folders (`ZKFPCap.dll`, `fpslib.dll`,
  `zkfpslibLow.dll`, `fppswsk12.dll`, `libiomp5md.dll`, `libusb0.dll`,
  and the `ZKFPSensors\` subfolder). These were bundled with the project
  already — don't move the `.exe` out on its own.
- The ZK9500 must be physically plugged in before running either
  command.

## Commands

### `enroll` — capture a new fingerprint

```
zk9500-attendance.exe enroll ["Staff Name"]
```

The name argument is optional — it's only echoed back in the output for
your convenience, nothing is stored or validated against it.

**What happens:** the tool asks for the same finger to be scanned
**3 times** (prompts print to stderr, so they won't clutter the JSON
output). This isn't arbitrary — it's ZKTeco's own required enrollment
pattern, and produces a noticeably more reliable template than a single
scan.

**Output (stdout), on success:**
```json
{"event":"enrolled","name":"Chidi","template_base64":"AbCdEf...","timestamp":"2026-09-04T21:30:00+00:00"}
```

Save `template_base64` wherever your app already stores staff records —
that string **is** the enrolled fingerprint. There's nothing else to
persist on this tool's side.

**On failure**, nothing is printed to stdout; an error message goes to
stderr and the process exits with a non-zero code. Example:
```
[FAIL] Scan 2/3 failed: Timed out waiting for a fingerprint
```

### `identify` — match a scan against known people

```
zk9500-attendance.exe identify <path-to-templates.json>
```
or, piping JSON in directly instead of writing a file first:
```
some-command | zk9500-attendance.exe identify -
```

**Input format** — a JSON array, one entry per enrolled person:
```json
[
  { "id": 1, "name": "Chidi", "template_base64": "AbCdEf..." },
  { "id": 2, "name": "Amaka", "template_base64": "XyZ123..." }
]
```
- `id` can be any whole number you like — it's just used internally for
  this one run to tell people apart, and gets echoed back so you can map
  the result to your own records. It does not need to persist or mean
  anything beyond this single call.
- `template_base64` is exactly what `enroll` gave you back for that
  person.

Build this array fresh from your own data before every call — the tool
has no memory between runs.

**What happens:** loads everyone's template into the sensor's matching
engine, then waits for one new scan.

**Output (stdout), on a match:**
```json
{"event":"identified","id":1,"name":"Chidi","score":92,"timestamp":"2026-09-04T21:30:00+00:00"}
```
Exit code `0`.

**Output (stdout), on no match:**
```json
{"event":"no_match","id":null,"name":null,"score":null,"timestamp":"2026-09-04T21:30:00+00:00"}
```
Exit code `1` — check the exit code if you need to distinguish "ran
successfully but nobody matched" from "matched."

**On a real error** (bad JSON input, device not found, etc.), nothing
is printed to stdout; an error goes to stderr, non-zero exit code.

## Calling it from your app

General pattern, regardless of language/framework:

1. Spawn `zk9500-attendance.exe` as a child process with the right
   arguments.
2. Capture **stdout** — that's where the one JSON result line appears.
   Ignore stderr for parsing purposes (it's just progress messages for
   a human watching the console); log it if useful for debugging.
3. Parse the captured stdout line as JSON.
4. Check the process exit code to distinguish success from failure/no
   match, rather than relying on JSON shape alone.

Example shape in pseudocode:
```
result = run_process("zk9500-attendance.exe", ["identify", "templates.json"])
if result.exit_code == 0:
    data = json.parse(result.stdout)
    # data.name, data.id, data.score are the match
elif result.exit_code == 1:
    data = json.parse(result.stdout)
    # data.event == "no_match"
else:
    # real error -- check result.stderr
```

## Typical flow for a restaurant clock-in kiosk

1. **One-time, per staff member:** run `enroll "Name"`, take the
   returned `template_base64`, save it against that staff member's
   record in your own system.
2. **Every clock-in/out attempt:** build the `templates.json` array
   from all currently-active staff records in your system, run
   `identify templates.json`, and use the result to log the actual
   clock-in/out event in your own database — this tool doesn't know or
   care whether it's a clock-in or clock-out, that decision belongs to
   your app's own logic (e.g. "was this person already clocked in?").

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| `Could not load libzkfp.dll` | The `.exe` isn't sitting next to the bundled DLLs — check the folder layout. |
| `ZKFPM_OpenDevice(0) returned NULL` | Sensor not plugged in, or another process (another instance of this tool, or ZKTeco's own demo) already has it open. |
| `Timed out waiting for a fingerprint` | No finger was placed within 10 seconds — just retry. |
| `Invalid templates JSON` | Check the input array matches the exact field names (`id`, `name`, `template_base64`) and is valid JSON. |
| Exit code `1` with `"event":"no_match"` | Working as intended — the scanned finger didn't match anyone in the supplied list. |