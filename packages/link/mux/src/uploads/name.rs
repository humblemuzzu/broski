//! The name an uploaded file is kept under: the phone's name for it reduced to a plain file name,
//! so no name can reach outside the folder or mean anything to a shell.

/// Characters of the phone's name kept, the rest of a long name cut.
const MAX_NAME_CHARS: usize = 100;
const FALLBACK: &str = "file";

/// The last path component, every character outside `[A-Za-z0-9._-]` as `_`, no leading dot (no
/// hidden file, no `..`), at most `MAX_NAME_CHARS`; `file` when nothing is left.
pub(crate) fn sanitized(name: &str) -> String {
    let last = name.rsplit(['/', '\\']).next().unwrap_or(name);
    let kept: String = last
        .chars()
        .map(|c| match c {
            'A'..='Z' | 'a'..='z' | '0'..='9' | '.' | '_' | '-' => c,
            _ => '_',
        })
        .take(MAX_NAME_CHARS)
        .collect();
    let kept = kept.trim_start_matches('.');
    if kept.is_empty() {
        FALLBACK.to_owned()
    } else {
        kept.to_owned()
    }
}

#[cfg(test)]
mod tests {
    use super::sanitized;

    #[test]
    fn a_name_cannot_leave_the_folder_or_speak_to_a_shell() {
        assert_eq!(sanitized("../x"), "x");
        assert_eq!(sanitized("..\\..\\x.txt"), "x.txt");
        assert_eq!(sanitized("a;b $(rm -rf ~)"), "a_b___rm_-rf___");
        assert_eq!(sanitized("résumé 🙂.pdf"), "r_sum___.pdf");
        assert_eq!(sanitized(".."), "file");
        assert_eq!(sanitized("dir/"), "file");
        assert_eq!(sanitized(".env"), "env");
        assert_eq!(sanitized(&"y".repeat(500)).len(), 100);
    }
}
