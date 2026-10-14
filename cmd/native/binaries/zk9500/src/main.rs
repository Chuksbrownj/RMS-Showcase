// main.rs -- stateless CLI. No local database at all: the ePOS app owns
// staff data and attendance history in whatever system it already uses.
// This tool's only job is fingerprint work -- enroll a finger into a
// template, or identify a scan against templates the caller supplies --
// and hand back JSON either way.
//
// Usage:
//   zk9500-attendance enroll ["Staff Name"]
//     -> scans 3 times, merges into one template, prints JSON with the
//        base64-encoded template. The caller decides where to store it.
//
//   zk9500-attendance identify <templates.json | ->
//     -> reads a JSON array of already-enrolled people (see format
//        below) from a file or stdin, loads them into the sensor's
//        matching engine, captures one new scan, and prints JSON saying
//        who matched (or that nobody did).
//
// Input format for `identify` (an array, e.g. templates.json):
//   [
//     { "id": 1, "name": "Chidi", "template_base64": "..." },
//     { "id": 2, "name": "Amaka", "template_base64": "..." }
//   ]
// "id" can be any u32 you like -- it's only used internally for this one
// run to tell matches apart, and is echoed back in the result so you can
// map it back to your own records.

mod fp;

use base64::{engine::general_purpose::STANDARD, Engine};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use std::env;
use std::fs;
use std::io::{self, Read, Write};
use std::process::ExitCode;

#[derive(Serialize)]
struct EnrollResult {
    event: &'static str,
    name: Option<String>,
    template_base64: String,
    timestamp: String,
}

#[derive(Deserialize)]
struct EnrolledPerson {
    id: u32,
    name: String,
    template_base64: String,
}

#[derive(Serialize)]
struct IdentifyResult {
    event: &'static str, // "identified" or "no_match"
    id: Option<u32>,
    name: Option<String>,
    score: Option<u32>,
    timestamp: String,
}

fn main() -> ExitCode {
    let args: Vec<String> = env::args().collect();
    if args.len() < 2 {
        eprintln!("Usage:");
        eprintln!("  zk9500-attendance enroll [\"Staff Name\"]");
        eprintln!("  zk9500-attendance identify <templates.json | ->");
        return ExitCode::FAILURE;
    }

    match args[1].as_str() {
        "enroll" => cmd_enroll(args.get(2).map(|s| s.as_str())),
        "identify" => {
            if args.len() < 3 {
                eprintln!("Usage: zk9500-attendance identify <templates.json | ->");
                return ExitCode::FAILURE;
            }
            cmd_identify(&args[2])
        }
        other => {
            eprintln!("[FAIL] Unknown command '{other}'");
            ExitCode::FAILURE
        }
    }
}

fn cmd_enroll(name: Option<&str>) -> ExitCode {
    let device = match fp::FpDevice::open() {
        Ok(d) => d,
        Err(e) => return fail(&format!("Could not open fingerprint device: {e}")),
    };

    // ZKTeco's enrollment pattern: 3 separate scans merged into one
    // registration template. This is their documented, required
    // pattern (ZKFPM_DBMerge takes exactly 3 templates), not a choice
    // we made up.
    let mut templates: Vec<Vec<u8>> = Vec::new();
    for i in 1..=3 {
        eprintln!(">>> Scan {i}/3: place finger on the sensor...");
        match device.capture_template(10) {
            Ok(t) => templates.push(t),
            Err(e) => return fail(&format!("Scan {i}/3 failed: {e}")),
        }
        if i < 3 {
            eprintln!("    Got it. Lift your finger...");
            std::thread::sleep(std::time::Duration::from_millis(800));
        }
    }

    let reg_template = match device.merge_templates(&templates[0], &templates[1], &templates[2]) {
        Ok(t) => t,
        Err(e) => return fail(&format!("Could not merge scans: {e}")),
    };

    let result = EnrollResult {
        event: "enrolled",
        name: name.map(|s| s.to_string()),
        template_base64: STANDARD.encode(&reg_template),
        timestamp: Utc::now().to_rfc3339(),
    };
    println!("{}", serde_json::to_string(&result).unwrap());
    io::stdout().flush().ok();
    ExitCode::SUCCESS
}

fn cmd_identify(source: &str) -> ExitCode {
    let raw = if source == "-" {
        let mut s = String::new();
        if let Err(e) = io::stdin().read_to_string(&mut s) {
            return fail(&format!("Could not read stdin: {e}"));
        }
        s
    } else {
        match fs::read_to_string(source) {
            Ok(s) => s,
            Err(e) => return fail(&format!("Could not read '{source}': {e}")),
        }
    };

    let people: Vec<EnrolledPerson> = match serde_json::from_str(&raw) {
        Ok(p) => p,
        Err(e) => return fail(&format!("Invalid templates JSON: {e}")),
    };
    if people.is_empty() {
        return fail("Templates list is empty -- nobody to match against");
    }

    let device = match fp::FpDevice::open() {
        Ok(d) => d,
        Err(e) => return fail(&format!("Could not open fingerprint device: {e}")),
    };

    // Decode each supplied template and load it into the sensor's
    // matching engine. This has to happen every run -- the SDK doesn't
    // remember anything between process starts, which is exactly why
    // the caller has to supply the full list each time.
    for p in &people {
        let template = match STANDARD.decode(&p.template_base64) {
            Ok(t) => t,
            Err(e) => {
                return fail(&format!(
                    "Could not decode template for '{}' (id {}): {e}",
                    p.name, p.id
                ))
            }
        };
        if let Err(e) = device.db_add(p.id, &template) {
            return fail(&format!("Could not load '{}' into device: {e}", p.name));
        }
    }

    eprintln!(">>> Place finger on the sensor...");
    let capture = match device.capture_template(10) {
        Ok(t) => t,
        Err(e) => return fail(&e),
    };

    let result = match device.identify(&capture) {
        Some((fid, score)) => {
            let matched = people.iter().find(|p| p.id == fid);
            IdentifyResult {
                event: "identified",
                id: Some(fid),
                name: matched.map(|p| p.name.clone()),
                score: Some(score),
                timestamp: Utc::now().to_rfc3339(),
            }
        }
        None => IdentifyResult {
            event: "no_match",
            id: None,
            name: None,
            score: None,
            timestamp: Utc::now().to_rfc3339(),
        },
    };

    let matched = result.event == "identified";
    println!("{}", serde_json::to_string(&result).unwrap());
    io::stdout().flush().ok();
    if matched {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}

fn fail(msg: &str) -> ExitCode {
    eprintln!("[FAIL] {msg}");
    ExitCode::FAILURE
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_enrolled_people_json() {
        let json = r#"[
            {"id": 1, "name": "Chidi", "template_base64": "aGVsbG8="},
            {"id": 2, "name": "Amaka", "template_base64": "d29ybGQ="}
        ]"#;
        let people: Vec<EnrolledPerson> = serde_json::from_str(json).unwrap();
        assert_eq!(people.len(), 2);
        assert_eq!(people[0].id, 1);
        assert_eq!(people[0].name, "Chidi");
        assert_eq!(people[1].name, "Amaka");
    }

    #[test]
    fn base64_roundtrip_matches_real_template_size() {
        // Simulate a real-sized template (matches MAX_TEMPLATE_SIZE)
        // to make sure encode/decode survives realistic data, not just
        // a short string.
        let fake_template: Vec<u8> = (0..fp::MAX_TEMPLATE_SIZE as u8).cycle().take(2048).collect();
        let encoded = STANDARD.encode(&fake_template);
        let decoded = STANDARD.decode(&encoded).unwrap();
        assert_eq!(decoded, fake_template);
    }

    #[test]
    fn identify_result_serializes_correctly_for_no_match() {
        let result = IdentifyResult {
            event: "no_match",
            id: None,
            name: None,
            score: None,
            timestamp: "2026-01-01T00:00:00+00:00".to_string(),
        };
        let json = serde_json::to_string(&result).unwrap();
        assert!(json.contains("\"event\":\"no_match\""));
        assert!(json.contains("\"id\":null"));
    }

    #[test]
    fn identify_result_serializes_correctly_for_match() {
        let result = IdentifyResult {
            event: "identified",
            id: Some(2),
            name: Some("Amaka".to_string()),
            score: Some(91),
            timestamp: "2026-01-01T00:00:00+00:00".to_string(),
        };
        let json = serde_json::to_string(&result).unwrap();
        assert!(json.contains("\"id\":2"));
        assert!(json.contains("\"name\":\"Amaka\""));
        assert!(json.contains("\"score\":91"));
    }

    #[test]
    fn rejects_malformed_json_gracefully() {
        let bad_json = r#"[{"id": "not-a-number", "name": "Chidi"}]"#;
        let result: Result<Vec<EnrolledPerson>, _> = serde_json::from_str(bad_json);
        assert!(result.is_err());
    }
}