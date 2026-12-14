//! Dictation both phone apps do the same way (`docs/architecture/dictation.md`). No I/O: the apps
//! record and send the bytes the request builders here build, as they send `decisionLetter`'s.

mod gemini;
mod grok;
mod insert;
mod languages;
mod multipart;
mod terms;
mod types;
mod words;

pub use gemini::{ENDPOINT as GEMINI_ENDPOINT, MODEL as GEMINI_MODEL};
pub use grok::{ENDPOINT as GROK_ENDPOINT, MODEL as GROK_MODEL};
pub use insert::{insert_dictation, DictationInsert};
pub use languages::DictationLanguage;
pub use terms::{dictation_terms, DictationSources, MAX_TERMS, MAX_TERM_CHARS};
pub use types::{DictationEngine, DictationError, HttpRequest, Recording, Transcription};

/// The request transcribing `recording` with `engine` under `api_key`.
pub fn transcription_request(
    engine: DictationEngine,
    api_key: &str,
    recording: &Recording,
    language: Option<&str>,
    terms: &[String],
) -> HttpRequest {
    match engine {
        DictationEngine::Grok => grok::transcription_request(api_key, recording, language, terms),
        DictationEngine::Gemini => {
            gemini::transcription_request(api_key, recording, language, terms)
        }
    }
}

/// A request that succeeds only when `api_key` can transcribe; its answer reads with
/// [`transcription_result`].
pub fn key_check_request(engine: DictationEngine, api_key: &str) -> HttpRequest {
    match engine {
        DictationEngine::Grok => grok::key_check_request(api_key),
        DictationEngine::Gemini => gemini::key_check_request(api_key),
    }
}

/// What `engine`'s answer says, from its HTTP status and body.
pub fn transcription_result(
    engine: DictationEngine,
    status: u16,
    body: &[u8],
) -> Result<Transcription, DictationError> {
    match engine {
        DictationEngine::Grok => grok::transcription_result(status, body),
        DictationEngine::Gemini => gemini::transcription_result(status, body),
    }
}

/// Every language `engine` lists, by name.
pub fn dictation_languages(engine: DictationEngine) -> Vec<DictationLanguage> {
    languages::for_engine(engine)
}

/// The canonical language code for `engine`, or `None` when it does not list it.
pub fn language_code(engine: DictationEngine, code: &str) -> Option<String> {
    languages::language_code(engine, code)
}
