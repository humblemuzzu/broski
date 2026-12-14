//! The dictation exports, called as the apps call them: owned values in, records out.

use broski_contract::{AttachmentRef, TranscriptItem, UserMessageItem};
use broski_core::{
    dictation_error_retryable, dictation_key_check, dictation_language_code, dictation_languages,
    dictation_request, dictation_result, dictation_terms, DictationEngine,
};
use broski_voice::{DictationError, DictationSources};
use serde_json::Value;

fn sources() -> DictationSources {
    let message = UserMessageItem {
        id: "u1".to_owned(),
        at: None,
        text: "Rename `isLoading` in SessionView.swift".to_owned(),
        attachments: Vec::<AttachmentRef>::new(),
        client_request_id: None,
    };
    DictationSources {
        items: vec![TranscriptItem::UserMessage(message)],
        folder: None,
        git: None,
        cwd: Some("/Users/me/broski".to_owned()),
        dictionary: vec!["Zanzibar".to_owned()],
    }
}

#[test]
fn a_session_gives_names_for_either_engine() {
    let terms = dictation_terms(sources());
    assert_eq!(terms[..2], ["Zanzibar", "broski"]);
    assert!(
        terms.contains(&"isLoading".to_owned()) && terms.contains(&"SessionView.swift".to_owned()),
        "{terms:?}"
    );
}

#[test]
fn each_engine_builds_its_own_request() {
    let audio = b"audio".to_vec();
    let terms = vec!["isLoading".to_owned()];

    let grok = dictation_request(
        DictationEngine::Grok,
        "xai-key".to_owned(),
        audio.clone(),
        "dictation.m4a".to_owned(),
        "audio/mp4".to_owned(),
        Some("en".to_owned()),
        terms.clone(),
    );
    assert_eq!(grok.url, "https://api.x.ai/v1/stt");
    assert!(grok
        .headers
        .iter()
        .any(|header| header.name == "Authorization" && header.value == "Bearer xai-key"));
    assert!(String::from_utf8_lossy(&grok.body).contains("name=\"keyterm\"\r\n\r\nisLoading"));

    let gemini = dictation_request(
        DictationEngine::Gemini,
        "gemini-key".to_owned(),
        audio,
        "dictation.m4a".to_owned(),
        "audio/m4a".to_owned(),
        Some("en".to_owned()),
        terms,
    );
    assert_eq!(
        gemini.url,
        "https://generativelanguage.googleapis.com/v1beta/interactions"
    );
    assert!(gemini
        .headers
        .iter()
        .any(|header| header.name == "x-goog-api-key" && header.value == "gemini-key"));
    let body: Value = serde_json::from_slice(&gemini.body).unwrap();
    assert_eq!(body["model"], "gemini-transcribe-1");
    assert_eq!(
        body["generation_config"]["transcription_config"]["custom_vocabulary"],
        serde_json::json!(["isLoading"])
    );
}

#[test]
fn answers_read_as_a_transcript_or_a_failure_for_either_engine() {
    let grok = dictation_result(
        DictationEngine::Grok,
        200,
        br#"{"text":"run bun test","language":"en","duration":1.5}"#.to_vec(),
    )
    .unwrap();
    assert_eq!(grok.text, "run bun test");
    let gemini = dictation_result(
        DictationEngine::Gemini,
        200,
        br#"{"id":"v1","status":"completed","object":"interaction","steps":[{"content":[{"type":"text","text":"run bun test"}]}]}"#.to_vec(),
    )
    .unwrap();
    assert_eq!(gemini.text, "run bun test");
    let grok_refused = dictation_result(
        DictationEngine::Grok,
        400,
        br#"{"error":"Incorrect API key provided."}"#.to_vec(),
    )
    .unwrap_err();
    assert!(matches!(grok_refused, DictationError::InvalidKey { .. }));
    let gemini_refused = dictation_result(
        DictationEngine::Gemini,
        400,
        br#"[{"error":{"code":400,"message":"API key not valid. Please pass a valid API key.","status":"INVALID_ARGUMENT","details":[{"reason":"API_KEY_INVALID"}]}}]"#.to_vec(),
    )
    .unwrap_err();
    assert!(matches!(gemini_refused, DictationError::InvalidKey { .. }));
    assert!(!dictation_error_retryable(gemini_refused));
    assert!(dictation_error_retryable(DictationError::Unavailable {
        status: 503,
        detail: String::new()
    }));
    assert!(
        dictation_key_check(DictationEngine::Grok, "key".to_owned())
            .body
            .len()
            > 8000
    );
    assert!(
        dictation_key_check(DictationEngine::Gemini, "key".to_owned())
            .body
            .len()
            > 8000
    );
    assert!(dictation_languages(DictationEngine::Grok)
        .iter()
        .any(|language| language.code == "en" && language.formats));
    assert!(dictation_languages(DictationEngine::Gemini)
        .iter()
        .any(|language| language.code == "en-US" && language.formats));
    assert_eq!(
        dictation_language_code(DictationEngine::Gemini, "en".to_owned()),
        Some("en-US".to_owned())
    );
    assert_eq!(
        dictation_language_code(DictationEngine::Grok, "en".to_owned()),
        Some("en".to_owned())
    );
}
