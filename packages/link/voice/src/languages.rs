use crate::types::DictationEngine;

/// A language the person may pin; `formats` when the engine writes its numbers, units and code the
/// written way.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DictationLanguage {
    pub code: String,
    pub name: String,
    pub formats: bool,
}

/// xAI's list for `grok-voice-transcribe-2.0` (docs.x.ai, Speech to Text, "Supported Languages").
const GROK_LANGUAGES: [(&str, &str); 38] = [
    ("ar", "Arabic"),
    ("bs", "Bosnian"),
    ("bg", "Bulgarian"),
    ("yue", "Cantonese"),
    ("ca", "Catalan"),
    ("zh", "Chinese (Mandarin)"),
    ("hr", "Croatian"),
    ("cs", "Czech"),
    ("da", "Danish"),
    ("nl", "Dutch"),
    ("en", "English"),
    ("fil", "Filipino"),
    ("fi", "Finnish"),
    ("fr", "French"),
    ("de", "German"),
    ("el", "Greek"),
    ("hi", "Hindi"),
    ("hu", "Hungarian"),
    ("id", "Indonesian"),
    ("it", "Italian"),
    ("ja", "Japanese"),
    ("ko", "Korean"),
    ("mk", "Macedonian"),
    ("ms", "Malay"),
    ("nb", "Norwegian (Bokmål)"),
    ("fa", "Persian"),
    ("pl", "Polish"),
    ("pt", "Portuguese"),
    ("ro", "Romanian"),
    ("ru", "Russian"),
    ("sk", "Slovak"),
    ("es", "Spanish"),
    ("sv", "Swedish"),
    ("th", "Thai"),
    ("tr", "Turkish"),
    ("uk", "Ukrainian"),
    ("ur", "Urdu"),
    ("vi", "Vietnamese"),
];

const GROK_FORMATTED: [&str; 11] = [
    "ar", "zh", "en", "fr", "de", "ja", "pt", "ru", "es", "sv", "vi",
];

/// Gemini Transcribe 1's BCP-47 locales (ai.google.dev/gemini-api/docs/transcribe, "Supported
/// languages"), sorted by name.
const GEMINI_LANGUAGES: [(&str, &str); 83] = [
    ("af-ZA", "Afrikaans"),
    ("am-ET", "Amharic"),
    ("ar-EG", "Arabic (Egypt)"),
    ("hy-AM", "Armenian"),
    ("as-IN", "Assamese"),
    ("az-AZ", "Azerbaijani"),
    ("be-BY", "Belarusian"),
    ("bn-BD", "Bengali (Bangladesh)"),
    ("bn-IN", "Bengali (India)"),
    ("bs-BA", "Bosnian"),
    ("bg-BG", "Bulgarian"),
    ("rup-BG", "Bulgarian (Aromanian)"),
    ("my-MM", "Burmese"),
    ("yue-Hant-HK", "Cantonese (Traditional)"),
    ("ca-ES", "Catalan"),
    ("ceb", "Cebuano"),
    ("km-KH", "Central Khmer"),
    ("hr-HR", "Croatian"),
    ("cs-CZ", "Czech"),
    ("da-DK", "Danish"),
    ("nl-NL", "Dutch"),
    ("en-GB", "English (Great Britain)"),
    ("en-IN", "English (India)"),
    ("en-US", "English (United States)"),
    ("et-EE", "Estonian"),
    ("fa-IR", "Farsi"),
    ("fil-PH", "Filipino"),
    ("fi-FI", "Finnish"),
    ("fr-FR", "French"),
    ("gl-ES", "Galician"),
    ("ka-GE", "Georgian"),
    ("de-DE", "German"),
    ("el-GR", "Greek"),
    ("gu-IN", "Gujarati"),
    ("ha-NG", "Hausa"),
    ("he-IL", "Hebrew"),
    ("hi-IN", "Hindi"),
    ("hu-HU", "Hungarian"),
    ("is-IS", "Icelandic"),
    ("id-ID", "Indonesian"),
    ("it-IT", "Italian"),
    ("ja-JP", "Japanese"),
    ("jv-ID", "Javanese"),
    ("kea-CV", "Kabuverdianu"),
    ("kn-IN", "Kannada"),
    ("kk-KZ", "Kazakh"),
    ("ko-KR", "Korean"),
    ("ky-KG", "Kyrgyz"),
    ("lv-LV", "Latvian"),
    ("ln-CD", "Lingala"),
    ("lt-LT", "Lithuanian"),
    ("mk-MK", "Macedonian"),
    ("ms-MY", "Malay"),
    ("ml-IN", "Malayalam"),
    ("mt-MT", "Maltese"),
    ("cmn-Hans-CN", "Mandarin Chinese (Simplified)"),
    ("mr-IN", "Marathi"),
    ("mn-MN", "Mongolian"),
    ("ne-NP", "Nepali"),
    ("nb-NO", "Norwegian"),
    ("or-IN", "Oriya"),
    ("pl-PL", "Polish"),
    ("pt-BR", "Portuguese (Brazil)"),
    ("pt-PT", "Portuguese (Portugal)"),
    ("pa-IN", "Punjabi"),
    ("pa-Guru-IN", "Punjabi (Gurmukhi script)"),
    ("ro-RO", "Romanian"),
    ("ru-RU", "Russian"),
    ("sr-RS", "Serbian"),
    ("sd-Arab-IN", "Sindhi (Arabic script)"),
    ("sk-SK", "Slovak"),
    ("sl-SI", "Slovenian"),
    ("es-419", "Spanish (Latin America)"),
    ("es-US", "Spanish (United States)"),
    ("sw-KE", "Swahili (Kenya)"),
    ("sv-SE", "Swedish"),
    ("tg-TJ", "Tajik"),
    ("te-IN", "Telugu"),
    ("th-TH", "Thai"),
    ("tr-TR", "Turkish"),
    ("uk-UA", "Ukrainian"),
    ("uz-UZ", "Uzbek"),
    ("vi-VN", "Vietnamese"),
];

/// The short codes xAI stored, mapped to the BCP-47 locale Gemini lists for them.
const GEMINI_LEGACY: [(&str, &str); 37] = [
    ("ar", "ar-EG"),
    ("bs", "bs-BA"),
    ("bg", "bg-BG"),
    ("yue", "yue-Hant-HK"),
    ("ca", "ca-ES"),
    ("zh", "cmn-Hans-CN"),
    ("hr", "hr-HR"),
    ("cs", "cs-CZ"),
    ("da", "da-DK"),
    ("nl", "nl-NL"),
    ("en", "en-US"),
    ("fil", "fil-PH"),
    ("fi", "fi-FI"),
    ("fr", "fr-FR"),
    ("de", "de-DE"),
    ("el", "el-GR"),
    ("hi", "hi-IN"),
    ("hu", "hu-HU"),
    ("id", "id-ID"),
    ("it", "it-IT"),
    ("ja", "ja-JP"),
    ("ko", "ko-KR"),
    ("mk", "mk-MK"),
    ("ms", "ms-MY"),
    ("nb", "nb-NO"),
    ("fa", "fa-IR"),
    ("pl", "pl-PL"),
    ("pt", "pt-BR"),
    ("ro", "ro-RO"),
    ("ru", "ru-RU"),
    ("sk", "sk-SK"),
    ("es", "es-419"),
    ("sv", "sv-SE"),
    ("th", "th-TH"),
    ("tr", "tr-TR"),
    ("uk", "uk-UA"),
    ("vi", "vi-VN"),
];

/// Every language the chosen engine lists, by name.
pub fn for_engine(engine: DictationEngine) -> Vec<DictationLanguage> {
    match engine {
        DictationEngine::Grok => GROK_LANGUAGES
            .iter()
            .map(|(code, name)| DictationLanguage {
                code: (*code).to_owned(),
                name: (*name).to_owned(),
                formats: GROK_FORMATTED.contains(code),
            })
            .collect(),
        DictationEngine::Gemini => GEMINI_LANGUAGES
            .iter()
            .map(|(code, name)| DictationLanguage {
                code: (*code).to_owned(),
                name: (*name).to_owned(),
                formats: true,
            })
            .collect(),
    }
}

/// The canonical code for a stored language, or `None` when the engine does not list it.
pub fn language_code(engine: DictationEngine, code: &str) -> Option<String> {
    match engine {
        DictationEngine::Grok => {
            let code = code.trim();
            GROK_LANGUAGES
                .iter()
                .find(|(known, _)| known.eq_ignore_ascii_case(code))
                .map(|(known, _)| (*known).to_owned())
        }
        DictationEngine::Gemini => resolve_gemini(code).map(str::to_owned),
    }
}

pub(crate) fn grok_known(code: &str) -> bool {
    GROK_LANGUAGES
        .iter()
        .any(|(known, _)| known.eq_ignore_ascii_case(code.trim()))
}

pub(crate) fn grok_formats(code: &str) -> bool {
    GROK_FORMATTED
        .iter()
        .any(|formatted| formatted.eq_ignore_ascii_case(code.trim()))
}

/// Gemini's locale for `code`, accepting the short codes xAI stored.
pub(crate) fn resolve_gemini(code: &str) -> Option<&'static str> {
    let code = code.trim();
    if let Some((known, _)) = GEMINI_LANGUAGES
        .iter()
        .find(|(known, _)| known.eq_ignore_ascii_case(code))
    {
        return Some(known);
    }
    GEMINI_LEGACY
        .iter()
        .find(|(old, _)| old.eq_ignore_ascii_case(code))
        .map(|(_, new)| *new)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn both_lists_are_sorted_and_mark_only_their_own_formatted_languages() {
        let grok = for_engine(DictationEngine::Grok);
        assert_eq!(grok.len(), 38);
        assert!(grok.windows(2).all(|pair| pair[0].name < pair[1].name));
        let grok_formatted = grok.iter().filter(|l| l.formats).count();
        assert_eq!(grok_formatted, GROK_FORMATTED.len());
        assert!(grok.iter().any(|l| l.code == "en" && l.formats));
        assert!(grok.iter().any(|l| l.code == "hi" && !l.formats));

        let gemini = for_engine(DictationEngine::Gemini);
        assert_eq!(gemini.len(), GEMINI_LANGUAGES.len());
        assert!(gemini.windows(2).all(|pair| pair[0].name < pair[1].name));
        assert!(gemini.iter().all(|language| language.formats));
        assert!(gemini.iter().any(|l| l.code == "en-US"));
        assert!(gemini.iter().any(|l| l.code == "cmn-Hans-CN"));
    }

    #[test]
    fn stored_codes_resolve_per_engine() {
        assert_eq!(
            language_code(DictationEngine::Grok, "en"),
            Some("en".to_owned())
        );
        assert_eq!(
            language_code(DictationEngine::Grok, "EN"),
            Some("en".to_owned())
        );
        assert_eq!(language_code(DictationEngine::Grok, "en-US"), None);
        assert_eq!(
            language_code(DictationEngine::Gemini, "en"),
            Some("en-US".to_owned())
        );
        assert_eq!(
            language_code(DictationEngine::Gemini, "zh"),
            Some("cmn-Hans-CN".to_owned())
        );
        assert_eq!(language_code(DictationEngine::Gemini, "ur"), None);
        assert_eq!(language_code(DictationEngine::Gemini, "xx"), None);
    }
}
