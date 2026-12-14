use base64::engine::general_purpose::STANDARD;
use serde_json::Value;

use super::*;

fn recording() -> Recording {
    Recording {
        audio: b"\x00\x00\x00\x1cftypM4A audio".to_vec(),
        file_name: "dictation.m4a".to_owned(),
        mime_type: "audio/m4a".to_owned(),
    }
}

fn json_body(request: &HttpRequest) -> Value {
    serde_json::from_slice(&request.body).unwrap()
}

fn header<'a>(request: &'a HttpRequest, name: &str) -> Option<&'a str> {
    request
        .headers
        .iter()
        .find(|(header, _)| header == name)
        .map(|(_, value)| value.as_str())
}

fn transcription_config(request: &HttpRequest) -> Value {
    json_body(request)["generation_config"]["transcription_config"].clone()
}

#[test]
fn a_request_carries_the_model_language_terms_and_the_inline_audio() {
    let terms = vec![
        "useEffect".to_owned(),
        " SwiftUI ".to_owned(),
        "x = 1".to_owned(),
    ];
    let request = transcription_request(" key\n", &recording(), Some("en"), &terms);
    assert_eq!(
        request.url,
        "https://generativelanguage.googleapis.com/v1beta/interactions"
    );
    assert_eq!(header(&request, "x-goog-api-key"), Some("key"));
    assert_eq!(header(&request, "Content-Type"), Some("application/json"));
    assert!(!request
        .headers
        .iter()
        .any(|(name, _)| name == "Authorization"));
    let body = json_body(&request);
    assert_eq!(body["model"], "gemini-transcribe-1");
    let audio = &body["input"][0];
    assert_eq!(audio["type"], "audio");
    assert_eq!(audio["mime_type"], "audio/m4a");
    assert_eq!(
        STANDARD.decode(audio["data"].as_str().unwrap()).unwrap(),
        recording().audio
    );
    assert_eq!(
        transcription_config(&request),
        json!({
            "language_codes": ["en-US"],
            "custom_vocabulary": ["useEffect", "SwiftUI"],
            "mode": { "type": "verbatim" }
        })
    );
}

#[test]
fn mpeg4_container_mime_becomes_geminis_m4a_name() {
    let mut other = recording();
    other.mime_type = "audio/mp4".to_owned();
    let request = transcription_request("k", &other, None, &[]);
    assert_eq!(json_body(&request)["input"][0]["mime_type"], "audio/m4a");
}

#[test]
fn a_short_language_code_is_resolved_and_an_unknown_one_left_out() {
    let hindi = transcription_request("k", &recording(), Some("hi"), &[]);
    assert_eq!(
        transcription_config(&hindi)["language_codes"],
        json!(["hi-IN"])
    );
    assert!(transcription_config(&hindi)
        .get("custom_vocabulary")
        .is_none());
    let unknown = transcription_request("k", &recording(), Some("xx"), &[]);
    let config = transcription_config(&unknown);
    assert!(config.get("language_codes").is_none());
    assert_eq!(config["mode"], json!({ "type": "verbatim" }));
}

#[test]
fn at_most_the_limit_of_terms_goes_out() {
    let terms: Vec<String> = (0..150).map(|n| format!("Term{n}")).collect();
    let request = transcription_request("k", &recording(), None, &terms);
    assert_eq!(
        transcription_config(&request)["custom_vocabulary"]
            .as_array()
            .unwrap()
            .len(),
        MAX_TERMS
    );
}

#[test]
fn the_key_check_is_a_short_silent_wav() {
    let request = key_check_request("k");
    let body = json_body(&request);
    let audio = &body["input"][0];
    assert_eq!(audio["mime_type"], "audio/wav");
    let wav = STANDARD.decode(audio["data"].as_str().unwrap()).unwrap();
    assert_eq!(&wav[..4], b"RIFF");
    assert_eq!(&wav[8..16], b"WAVEfmt ");
    assert_eq!(wav.len(), 44 + 8000);
    assert_eq!(
        u32::from_le_bytes(wav[4..8].try_into().unwrap()) as usize,
        wav.len() - 8
    );
    let config = transcription_config(&request);
    assert_eq!(config, json!({ "mode": { "type": "verbatim" } }));
}

#[test]
fn a_transcript_is_read_from_the_interactions_steps() {
    let body = br#"{
      "id": "v1_abc",
      "status": "completed",
      "steps": [{"type": "model_output", "content": [{"type": "text", "text": " Rename isLoading in SessionView.swift. "}]}],
      "object": "interaction",
      "model": "gemini-transcribe-1"
    }"#;
    assert_eq!(
        transcription_result(200, body),
        Ok(Transcription {
            text: "Rename isLoading in SessionView.swift.".to_owned()
        })
    );
    // Gemini answers silence with a completed interaction and no steps at all.
    let silent = br#"{"id":"v1_abc","status":"completed","object":"interaction","model":"gemini-transcribe-1"}"#;
    assert_eq!(
        transcription_result(200, silent),
        Ok(Transcription {
            text: String::new()
        })
    );
}

/// Google's own answers, as they came back on 14 Dec 2026.
#[test]
fn google_failures_read_as_what_the_person_can_do() {
    let wrong_key = br#"[{"error":{"code":400,"message":"API key not valid. Please pass a valid API key.","status":"INVALID_ARGUMENT","details":[{"@type":"type.googleapis.com/google.rpc.ErrorInfo","reason":"API_KEY_INVALID","domain":"googleapis.com","metadata":{"service":"generativelanguage.googleapis.com"}},{"@type":"type.googleapis.com/google.rpc.LocalizedMessage","locale":"en-US","message":"API key not valid. Please pass a valid API key."}]}}]"#;
    let Err(DictationError::InvalidKey { detail }) = transcription_result(400, wrong_key) else {
        panic!("an invalid key");
    };
    assert!(detail.starts_with("API key not valid"), "{detail}");
    let bad_audio = br#"{"error":{"message":"The value is invalid for 'input[0].data'. Expected string, corrupt base64","code":"invalid_request"}}"#;
    assert!(matches!(
        transcription_result(400, bad_audio),
        Err(DictationError::Rejected { .. })
    ));
    assert!(matches!(
        transcription_result(401, br#"{"error":{"message":"missing credentials"}}"#),
        Err(DictationError::InvalidKey { .. })
    ));
    let denied =
        br#"{"error":{"code":403,"message":"Permission denied","status":"PERMISSION_DENIED"}}"#;
    assert!(matches!(
        transcription_result(403, denied),
        Err(DictationError::Forbidden { .. })
    ));
    let billing = br#"{"error":{"code":403,"message":"Billing is not enabled for this project","status":"PERMISSION_DENIED"}}"#;
    assert!(matches!(
        transcription_result(403, billing),
        Err(DictationError::OutOfCredits { .. })
    ));
    let quota = br#"{"error":{"code":429,"message":"You exceeded your current quota","status":"RESOURCE_EXHAUSTED"}}"#;
    assert!(matches!(
        transcription_result(429, quota),
        Err(DictationError::RateLimited { .. })
    ));
    assert_eq!(
        transcription_result(413, b""),
        Err(DictationError::TooLarge)
    );
}

#[test]
fn only_passing_failures_are_retryable() {
    let busy = transcription_result(429, br#"{"error":{"message":"slow down"}}"#).unwrap_err();
    assert_eq!(
        busy,
        DictationError::RateLimited {
            detail: "slow down".to_owned()
        }
    );
    assert!(busy.retryable());
    let down = transcription_result(503, b"<html>upstream</html>").unwrap_err();
    assert_eq!(
        down,
        DictationError::Unavailable {
            status: 503,
            detail: "<html>upstream</html>".to_owned()
        }
    );
    assert!(down.retryable());
    let garbled = transcription_result(200, b"not json").unwrap_err();
    assert!(
        matches!(garbled, DictationError::Unexpected { status: 200, .. }) && garbled.retryable()
    );
    assert!(
        !transcription_result(400, br#"{"error":{"message":"API key not valid"}}"#)
            .unwrap_err()
            .retryable()
    );
    assert!(!DictationError::TooLarge.retryable());
}
