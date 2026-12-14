//! Google's Gemini Transcribe 1 on the Interactions API (ai.google.dev/gemini-api/docs/transcribe):
//! one JSON POST with the whole recording inline as base64, answered once with the transcript.

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use serde_json::{json, Map, Value};

use crate::languages;
use crate::terms::MAX_TERMS;
use crate::types::{excerpt, DictationError, HttpRequest, Recording, Transcription};
use crate::words;

pub const ENDPOINT: &str = "https://generativelanguage.googleapis.com/v1beta/interactions";
pub const MODEL: &str = "gemini-transcribe-1";

/// The request transcribing `recording` under `api_key`. `language` pins the spoken language
/// (a stored short code or BCP-47 locale is resolved to Gemini's locale, or dropped leaving
/// detection to the model); `terms` are sent as Gemini's custom vocabulary, at most [`MAX_TERMS`],
/// each one the model would refuse left out. Verbatim mode keeps silence silent and still formats
/// numbers, punctuation and the custom terms.
pub fn transcription_request(
    api_key: &str,
    recording: &Recording,
    language: Option<&str>,
    terms: &[String],
) -> HttpRequest {
    let language = language.and_then(languages::resolve_gemini);
    let terms: Vec<&str> = terms
        .iter()
        .map(|term| term.trim())
        .filter(|term| words::sendable(term))
        .take(MAX_TERMS)
        .collect();
    let mut transcription = Map::new();
    if let Some(code) = language {
        transcription.insert("language_codes".to_owned(), json!([code]));
    }
    if !terms.is_empty() {
        transcription.insert("custom_vocabulary".to_owned(), json!(terms));
    }
    transcription.insert("mode".to_owned(), json!({ "type": "verbatim" }));
    let body = json!({
        "model": MODEL,
        "input": [{
            "type": "audio",
            "data": STANDARD.encode(&recording.audio),
            "mime_type": gemini_mime_type(&recording.mime_type),
        }],
        "generation_config": { "transcription_config": transcription },
    });
    HttpRequest {
        url: ENDPOINT.to_owned(),
        headers: vec![
            ("x-goog-api-key".to_owned(), api_key.trim().to_owned()),
            ("Content-Type".to_owned(), "application/json".to_owned()),
            ("Accept".to_owned(), "application/json".to_owned()),
        ],
        body: serde_json::to_vec(&body).expect("a JSON value serializes"),
    }
}

/// The MIME types Gemini's Interactions API lists for audio; AAC in an MPEG-4 container is
/// `audio/m4a` there, not `audio/mp4`.
fn gemini_mime_type(mime_type: &str) -> &str {
    match mime_type.trim() {
        "audio/mp4" | "" => "audio/m4a",
        other => other,
    }
}

/// Whether `api_key` can transcribe: a quarter second of silence, which Gemini answers with an
/// empty transcript for a working key and bills next to nothing. Read its answer with
/// [`transcription_result`].
pub fn key_check_request(api_key: &str) -> HttpRequest {
    let recording = Recording {
        audio: silence(),
        file_name: "check.wav".to_owned(),
        mime_type: "audio/wav".to_owned(),
    };
    transcription_request(api_key, &recording, None, &[])
}

/// 250 ms of 16 kHz mono 16-bit silence as a WAV file.
fn silence() -> Vec<u8> {
    const RATE: u32 = 16_000;
    let data = vec![0u8; (RATE / 4 * 2) as usize];
    let mut wav = Vec::with_capacity(44 + data.len());
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&(36 + data.len() as u32).to_le_bytes());
    wav.extend_from_slice(b"WAVEfmt ");
    wav.extend_from_slice(&16u32.to_le_bytes());
    wav.extend_from_slice(&1u16.to_le_bytes());
    wav.extend_from_slice(&1u16.to_le_bytes());
    wav.extend_from_slice(&RATE.to_le_bytes());
    wav.extend_from_slice(&(RATE * 2).to_le_bytes());
    wav.extend_from_slice(&2u16.to_le_bytes());
    wav.extend_from_slice(&16u16.to_le_bytes());
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&(data.len() as u32).to_le_bytes());
    wav.extend_from_slice(&data);
    wav
}

/// What Gemini's answer to [`transcription_request`] or [`key_check_request`] says.
pub fn transcription_result(status: u16, body: &[u8]) -> Result<Transcription, DictationError> {
    let json: Option<Value> = serde_json::from_slice(body).ok();
    if status == 200 {
        return json
            .as_ref()
            .and_then(transcription)
            .ok_or_else(|| DictationError::Unexpected {
                status,
                detail: excerpt(body),
            });
    }
    let error = json.as_ref().and_then(google_error);
    let detail = error
        .as_ref()
        .map(|error| error.detail.clone())
        .unwrap_or_else(|| excerpt(body));
    let words = error
        .as_ref()
        .map(|error| error.words.as_str())
        .unwrap_or_default();
    if (400..500).contains(&status) && (words.contains("credit") || words.contains("spending")) {
        return Err(DictationError::OutOfCredits { detail });
    }
    if (400..500).contains(&status) && words.contains("billing") && status != 400 {
        return Err(DictationError::OutOfCredits { detail });
    }
    Err(match status {
        400 if invalid_key(words) => DictationError::InvalidKey { detail },
        401 => DictationError::InvalidKey { detail },
        403 if invalid_key(words) => DictationError::InvalidKey { detail },
        402 => DictationError::OutOfCredits { detail },
        403 => DictationError::Forbidden { detail },
        413 => DictationError::TooLarge,
        429 => DictationError::RateLimited { detail },
        400 | 404 | 415 | 422 => DictationError::Rejected { detail },
        500..=599 => DictationError::Unavailable { status, detail },
        _ => DictationError::Unexpected { status, detail },
    })
}

fn invalid_key(words: &str) -> bool {
    words.contains("api_key_invalid")
        || words.contains("api key not valid")
        || words.contains("api key expired")
        || words.contains("invalid api key")
        || (words.contains("api key") && words.contains("not valid"))
}

struct GoogleError {
    detail: String,
    words: String,
}

/// Google's error object, bare or wrapped in a one-element array, with every message, status and
/// detail reason flattened for the checks above.
fn google_error(json: &Value) -> Option<GoogleError> {
    let error = match json {
        Value::Array(items) => items.iter().find_map(|item| item.get("error"))?,
        _ => json.get("error")?,
    };
    if let Some(message) = error.as_str() {
        return Some(GoogleError {
            detail: message.to_owned(),
            words: message.to_lowercase(),
        });
    }
    let detail = error
        .get("message")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .unwrap_or_else(|| error.to_string());
    let mut words = String::new();
    for key in ["message", "status", "code"] {
        if let Some(value) = error.get(key).and_then(Value::as_str) {
            words.push_str(value);
            words.push(' ');
        }
        if let Some(value) = error.get(key).and_then(Value::as_u64) {
            words.push_str(&value.to_string());
            words.push(' ');
        }
    }
    if let Some(details) = error.get("details").and_then(Value::as_array) {
        for item in details {
            for key in ["reason", "message"] {
                if let Some(value) = item.get(key).and_then(Value::as_str) {
                    words.push_str(value);
                    words.push(' ');
                }
            }
            if let Some(metadata) = item.get("metadata").and_then(Value::as_object) {
                for value in metadata.values().filter_map(Value::as_str) {
                    words.push_str(value);
                    words.push(' ');
                }
            }
        }
    }
    Some(GoogleError {
        detail,
        words: words.to_lowercase(),
    })
}

fn transcription(json: &Value) -> Option<Transcription> {
    if json.get("error").is_some() {
        return None;
    }
    let known = json.get("status").is_some()
        || json.get("steps").is_some()
        || json.get("object").and_then(Value::as_str) == Some("interaction");
    if !known {
        return None;
    }
    if let Some(status) = json.get("status").and_then(Value::as_str) {
        if status != "completed" {
            return None;
        }
    }
    let mut parts = Vec::new();
    if let Some(steps) = json.get("steps").and_then(Value::as_array) {
        for step in steps {
            let Some(content) = step.get("content").and_then(Value::as_array) else {
                continue;
            };
            for item in content {
                if item
                    .get("type")
                    .and_then(Value::as_str)
                    .is_some_and(|kind| kind != "text")
                {
                    continue;
                }
                if let Some(text) = item.get("text").and_then(Value::as_str) {
                    let text = text.trim();
                    if !text.is_empty() {
                        parts.push(text.to_owned());
                    }
                }
            }
        }
    }
    Some(Transcription {
        text: parts.join(" "),
    })
}

#[cfg(test)]
#[path = "gemini_tests.rs"]
mod tests;
