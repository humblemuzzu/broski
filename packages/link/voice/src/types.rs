//! What both dictation providers share: the engine the person chose, the request the app sends,
//! the recording, the transcript, and why a provider refused.

/// Which speech model transcribes: xAI's Grok on `api.x.ai`, or Google's Gemini on
/// `generativelanguage.googleapis.com`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DictationEngine {
    Grok,
    Gemini,
}

/// What the app sends with its own HTTP stack, byte for byte.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HttpRequest {
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

/// A recording as the app's recorder wrote it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Recording {
    pub audio: Vec<u8>,
    pub file_name: String,
    pub mime_type: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Transcription {
    /// Empty when nothing was said.
    pub text: String,
}

/// Why a provider did not transcribe. `detail` is its own words when it gave any.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DictationError {
    InvalidKey {
        detail: String,
    },
    /// The account behind the key is out of quota or credits, or billing is not set up.
    OutOfCredits {
        detail: String,
    },
    /// The key or its project may not use the model, or is blocked.
    Forbidden {
        detail: String,
    },
    RateLimited {
        detail: String,
    },
    TooLarge,
    /// The request itself was refused: audio the model could not decode, a parameter it did not take.
    Rejected {
        detail: String,
    },
    Unavailable {
        status: u16,
        detail: String,
    },
    /// An answer this crate does not know how to read.
    Unexpected {
        status: u16,
        detail: String,
    },
}

impl std::fmt::Display for DictationError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            DictationError::InvalidKey { detail } => {
                write!(f, "the speech service refused the API key: {detail}")
            }
            DictationError::OutOfCredits { detail } => {
                write!(f, "the account has no credits or quota left: {detail}")
            }
            DictationError::Forbidden { detail } => {
                write!(f, "the key is not allowed to transcribe: {detail}")
            }
            DictationError::RateLimited { detail } => {
                write!(f, "the service is limiting requests: {detail}")
            }
            DictationError::TooLarge => {
                f.write_str("the recording is larger than the service takes")
            }
            DictationError::Rejected { detail } => {
                write!(f, "the service refused the request: {detail}")
            }
            DictationError::Unavailable { status, detail } => {
                write!(f, "the service is unavailable ({status}): {detail}")
            }
            DictationError::Unexpected { status, detail } => {
                write!(
                    f,
                    "an answer the service does not document ({status}): {detail}"
                )
            }
        }
    }
}

impl std::error::Error for DictationError {}

impl DictationError {
    /// Whether the same recording may go again unchanged.
    pub fn retryable(&self) -> bool {
        match self {
            DictationError::RateLimited { .. } | DictationError::Unavailable { .. } => true,
            DictationError::Unexpected { status, .. } => *status >= 500 || *status == 200,
            _ => false,
        }
    }
}

/// At most 300 characters of a body that was not the JSON expected, for a log or a detail line.
pub(crate) fn excerpt(body: &[u8]) -> String {
    String::from_utf8_lossy(body)
        .chars()
        .take(300)
        .collect::<String>()
        .trim()
        .to_owned()
}
