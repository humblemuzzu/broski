# Dictation

The composer's mic turns speech into prompt text, in both apps and in New session. The phone records
and uploads; the bridge and the Mac take no part, so dictation works while the Mac is out of reach.

```
mic → AAC .m4a (16 kHz mono, 32 kbit/s) ─┐
session items, folder listing, git status ┼→ broski-voice: up to 100 names → request for the chosen model
the person's own words ──────────────────┘        │
                    Gemini: POST generativelanguage.googleapis.com/v1beta/interactions (JSON, audio base64)
                    Grok:   POST api.x.ai/v1/stt (multipart/form-data, the file last)
                                                  │
                       broski-voice reads the answer → text into the draft, or a problem
```

## Two engines, one recording

Settings › Voice chooses the speech model; new installs start on **Gemini Transcribe 1**
(`gemini-transcribe-1`), and **xAI's Grok Voice Transcribe 2.0** (`grok-voice-transcribe-2.0`) stays
selectable alongside it. Each model keeps its own API key in the keychain/vault and its own pinned
language, so switching models never throws the other one's setup away. Settings shows the chosen
model's key, language list and pricing; the gesture, the glow, the notices and the fallback are the
same for both.

**Gemini Transcribe 1** (ai.google.dev/gemini-api/docs/transcribe) is Google's pre-recorded
speech-to-text model: recordings up to 8 hours, 83 BCP-47 locales listed in its supported-languages
table (the page counts up to 93 languages), formatting and normalization, and up to 1,000 custom
vocabulary terms, about $0.19 per hour of speech ($0.0032/min
blended) on the paid tier and free within AI Studio's limits. The app records one clip and uploads it
when the person stops talking, so it uses the batch Interactions API (`POST /v1beta/interactions`)
rather than Gemini Transcribe Live 1 (`gemini-transcribe-live-1`), which streams interim and
finalized transcripts over the Live API WebSocket while audio is still arriving. The batch request
answers once, when the transcript is ready; on 14 Dec 2026 the verbatim request for a short AAC
`.m4a` clip took about 5.4 s, and the composer shows "Transcribing…" until the text lands. The
request pins the documented verbatim object, `mode: {"type": "verbatim"}`: on 250 ms of silence
verbatim returned an empty transcript while smart mode invented "👀", and verbatim still
capitalizes, punctuates and formats numbers and the custom vocabulary. Audio goes inline as base64
(2.4 MB at the 10-minute cap, well under the 20 MB inline audio request limit) with
`mime_type: "audio/m4a"`; a pinned language goes in `language_codes`, otherwise the model detects it
and handles code-switching.

**Grok Voice Transcribe 2.0** (docs.x.ai, Speech to Text) is xAI's speech-to-text model: 38 languages
(11 of them formatted), up to 100 key terms of at most 50 characters, about $0.10 per hour of speech.
Measured on 16 Nov 2026 at 647 ms p50 for a 10-second clip; its formatting writes "use effect hook in
session view dot T S X" as `useEffect hook in sessionView.tsx`, and it returns nothing for silence.
The upload is one `multipart/form-data` request with `model`, optional `language` and `format=true`,
the `keyterm` fields, and the `.m4a` file last.

## The shared part: `packages/link/voice` (`broski-voice`)

Pure, no I/O, exported through BroskiCore like `decisionLetter`:

- `dictation_terms(sources:)` — the names for the model, best first, at most 100 of at most 50
  characters each (the same set goes to either model; Gemini also takes up to 1,000). The person's
  own words come first, then the project folder's name, then what ranks highest: inline code and
  identifiers in the newest 120 transcript items (the person's weighted over the agent's, thinking
  and subagent text at half), the paths and commands of tool calls (read through `broski-render`'s
  `tool_look`, as the work fold reads them), changed files and the branch from git status, and the
  session folder's entries. A name's weight halves every 15 items back. Code blocks are skipped:
  their keywords are not what anyone says. Plain English and lowercase folder names like `src` are
  left out; the model spells those already.
- `dictation_request(engine:api_key:audio:file_name:mime_type:language:terms:)` — dispatches to the
  chosen engine. Gemini gets the JSON POST to
  `https://generativelanguage.googleapis.com/v1beta/interactions`: `model` `gemini-transcribe-1`,
  `input[0]` the audio inline as base64 with `mime_type` (`audio/m4a` for the recorder's AAC), and
  `generation_config.transcription_config` carrying `language_codes` (when pinned and known),
  `custom_vocabulary` and `mode: {"type": "verbatim"}`; the key goes in `x-goog-api-key`. Grok gets the xAI
  multipart upload to `https://api.x.ai/v1/stt` with `Authorization: Bearer`. Stored language codes
  are resolved per engine: xAI's short codes (`en`, `zh`, …) for Grok, Gemini's BCP-47 locales
  (`en-US`, `cmn-Hans-CN`, …) for Gemini, accepting the short codes as aliases; an unknown one is
  dropped, leaving detection to the model.
- `key_check_request(engine:api_key:)` — the same request with 250 ms of silence as a WAV: a working
  key gets an empty transcript from either service, so Save in Voice settings proves the key can
  transcribe, not only that it exists.
- `transcription_result(engine:status:body:)` — the transcript (Grok's `text`; Gemini's
  `steps[].content[].text`, empty when silence has no steps), or a `DictationError`: `InvalidKey`
  (401, 400 naming an invalid xAI key, or Google's 400/403 `API_KEY_INVALID` when its error body is
  wrapped in a one-element array), `OutOfCredits` (402, billing on 403, credit or spending words on
  4xx), `Forbidden`, `RateLimited` (429), `TooLarge` (413), `Rejected` (400/404/415/422, audio the
  service could not decode), `Unavailable` (5xx), `Unexpected`.
  `dictation_error_retryable(error:)` says whether the same recording may go again.
- `dictation_languages(engine:)` — xAI's 38 languages, marked where it formats, or Gemini's 83
  listed BCP-47 locales, every one formatted.
- `dictation_language_code(engine:code:)` — the canonical code for a stored language, or `nil` for
  one that engine does not list.

## The apps

| | iOS | Android |
|---|---|---|
| Controller | `Core/Voice/Dictation.swift`, one per app on `AppModel` | `core/voice/Dictation.kt`, one per process on `AppCore`, given to composers through `LocalDictation` |
| Recorder | `AVAudioRecorder`, `.playAndRecord` ducking other audio | `MediaRecorder`, `VOICE_RECOGNITION` source, transient audio focus |
| Upload | `URLSession` (ephemeral, 30 s request, 180 s resource) | `HttpURLConnection` (15 s connect, 60 s read) |
| Keys | the app's keychain: `xai-api-key` and `gemini-api-key` | the vault, sealed: `voice:xai-key` and `voice:gemini-key` |
| Settings | `@AppStorage` `voice.*` and `voice.geminiLanguage`, Settings › Voice | `SettingsStore` `voice.*` and `voice.geminiLanguage`, Settings › Voice |
| Model | `voice.engine` (`gemini` default, `grok` selectable) | `voice.engine` (`gemini` default, `grok` selectable) |
| No key | this iPhone's `DictationTranscriber`, with the names as `contextualStrings` | the phone's own recognizer (`RecognizerIntent`) |
| No connection | the same on-device fallback | the recording is kept for Try again |

The gesture: the recording starts on touch down. Held past 350 ms, release inserts and sliding 70 pt
left cancels; a shorter press keeps recording without the finger, and the mic becomes ✓ (insert)
beside ✕ (cancel). A recording under 500 ms is a slip and is dropped. Ten minutes is the most one
recording takes (2.4 MB). While dictating, "Listening…" and the timer take the field's place and the
Voice Glow rises from the composer's bottom edge with the recorder's level (iOS: VoiceGlowKit; Android:
its port, Android 13 and later), fading while a slide cancels; no second microphone opens for it; then
"Transcribing…"; then the text joins the draft after one space, or the failure shows what to do
(Try again keeps the recording; a key problem leads to Voice settings; a refused microphone to the
system's settings). "Send after dictating" sends the draft as the composer's button would. The app
leaving the screen ends a recording and transcribes it in the background time the system gives.

The names are gathered while the person speaks and waited on for at most 1.5 s once they stop: the
folder listing and git status come from the Mac (`fs.list`, `git.status`, at most once a minute per
folder), and a Mac that does not answer only means fewer names.

## Tests

- `cargo test -p broski-voice`: the name rules on real shapes (identifiers, paths, commands, prose),
  ranking and limits, each engine's request read back (Grok's multipart fields; Gemini's JSON with
  base64 audio, language resolution, custom vocabulary and mode), both services' own refusals as
  they came back, and both language lists. `packages/link/mobile/tests/voice.rs` calls the exports.
- iOS `VoiceTests`, Android `VoiceTest`: each engine's request reaches a local server byte for byte
  with its headers, a refused key asks for Voice settings, which failures are retryable, the keys and
  settings round trip.
- `scripts/e2e-ios-app.sh` (`VoiceEndToEndTests`): words and, given `BROSKI_E2E_GEMINI_KEY`, a Gemini
  key Google checked (the default model); then a tapped and a held recording in a chat, each of which
  has to come back from Gemini. The Mac says a line for its microphone; where the simulator hears
  silence, the round trip still has to end in "Didn't catch any words." Without a key the chat part
  is skipped: a simulator has no on-device speech models (`bestAvailableAudioFormat` answers `nil`,
  which the app reports).
- `scripts/test-android-real-machine.sh` (`RealMachineTest#u_…`, `VoiceFlow`): the same on the
  emulator, given `BROSKI_E2E_GEMINI_KEY`; `BROSKI_ANDROID_TESTS` runs it alone with the pairing test.
