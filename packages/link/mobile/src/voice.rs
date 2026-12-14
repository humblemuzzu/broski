//! Dictation (`broski-voice`): the names a session gives the speech model, and the request and
//! answer each speech engine uses (xAI's Grok or Google's Gemini Transcribe 1). Pure; the apps
//! record, send the request themselves, and hand the answer back.

use broski_contract::{FilesListed, GitStatusRead, TranscriptItem};
use broski_voice::{
    DictationEngine as CoreEngine, DictationError, DictationInsert, DictationLanguage,
    DictationSources, Recording, Transcription,
};

use crate::push::HttpHeader;

/// Which speech model transcribes.
#[derive(uniffi::Enum, Clone, Copy, Debug, PartialEq, Eq)]
pub enum DictationEngine {
    Grok,
    Gemini,
}

impl From<DictationEngine> for CoreEngine {
    fn from(engine: DictationEngine) -> Self {
        match engine {
            DictationEngine::Grok => CoreEngine::Grok,
            DictationEngine::Gemini => CoreEngine::Gemini,
        }
    }
}

#[uniffi::remote(Record)]
pub struct DictationSources {
    pub items: Vec<TranscriptItem>,
    pub folder: Option<FilesListed>,
    pub git: Option<GitStatusRead>,
    pub cwd: Option<String>,
    pub dictionary: Vec<String>,
}

#[uniffi::remote(Record)]
pub struct Transcription {
    pub text: String,
}

#[uniffi::remote(Record)]
pub struct DictationInsert {
    pub text: String,
    pub cursor_utf16: u32,
}

#[uniffi::remote(Record)]
pub struct DictationLanguage {
    pub code: String,
    pub name: String,
    pub formats: bool,
}

#[uniffi::remote(Error)]
pub enum DictationError {
    InvalidKey { detail: String },
    OutOfCredits { detail: String },
    Forbidden { detail: String },
    RateLimited { detail: String },
    TooLarge,
    Rejected { detail: String },
    Unavailable { status: u16, detail: String },
    Unexpected { status: u16, detail: String },
}

/// A request the app sends as it is: `POST` to `url` with `headers` and `body`.
#[derive(uniffi::Record)]
pub struct HttpRequest {
    pub url: String,
    pub headers: Vec<HttpHeader>,
    pub body: Vec<u8>,
}

impl From<broski_voice::HttpRequest> for HttpRequest {
    fn from(request: broski_voice::HttpRequest) -> Self {
        HttpRequest {
            url: request.url,
            headers: request
                .headers
                .into_iter()
                .map(|(name, value)| HttpHeader { name, value })
                .collect(),
            body: request.body,
        }
    }
}

/// The names to send with a recording, best first.
#[uniffi::export]
pub fn dictation_terms(sources: DictationSources) -> Vec<String> {
    broski_voice::dictation_terms(&sources)
}

/// The request transcribing a recording with `engine`; `language` `nil` lets it detect the
/// language.
#[uniffi::export]
pub fn dictation_request(
    engine: DictationEngine,
    api_key: String,
    audio: Vec<u8>,
    file_name: String,
    mime_type: String,
    language: Option<String>,
    terms: Vec<String>,
) -> HttpRequest {
    let recording = Recording {
        audio,
        file_name,
        mime_type,
    };
    broski_voice::transcription_request(
        engine.into(),
        &api_key,
        &recording,
        language.as_deref(),
        &terms,
    )
    .into()
}

/// A request that succeeds only when `api_key` can transcribe with `engine`; its answer reads with
/// `dictation_result`.
#[uniffi::export]
pub fn dictation_key_check(engine: DictationEngine, api_key: String) -> HttpRequest {
    broski_voice::key_check_request(engine.into(), &api_key).into()
}

/// What `engine` answered, from its HTTP status and body.
#[uniffi::export]
pub fn dictation_result(
    engine: DictationEngine,
    status: u16,
    body: Vec<u8>,
) -> Result<Transcription, DictationError> {
    broski_voice::transcription_result(engine.into(), status, &body)
}

/// Whether the same recording may be sent again unchanged.
#[uniffi::export]
pub fn dictation_error_retryable(error: DictationError) -> bool {
    error.retryable()
}

#[uniffi::export]
pub fn dictation_languages(engine: DictationEngine) -> Vec<DictationLanguage> {
    broski_voice::dictation_languages(engine.into())
}

/// The canonical language code for `engine`, or `None` when it does not list it.
#[uniffi::export]
pub fn dictation_language_code(engine: DictationEngine, code: String) -> Option<String> {
    broski_voice::language_code(engine.into(), &code)
}

/// Inserts a spoken transcript into `draft` at `cursor_utf16` (or the end when `nil`), respecting
/// CJK/no-space scripts and surrounding whitespace/punctuation.
#[uniffi::export]
pub fn dictation_insert(
    draft: String,
    cursor_utf16: Option<u32>,
    transcript: String,
    language: Option<String>,
) -> DictationInsert {
    broski_voice::insert_dictation(&draft, cursor_utf16, &transcript, language.as_deref())
}
