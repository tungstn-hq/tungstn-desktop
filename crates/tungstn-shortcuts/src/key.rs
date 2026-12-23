//! Platform key-name normalization.

#[derive(Clone, Copy)]
enum KeyPolicy {
    Macos,
    Windows,
}

/// Normalizes a configured macOS key name without validating native keycode availability.
pub fn normalize_macos_key(raw: &str) -> Option<String> {
    normalize_key(raw, KeyPolicy::Macos)
}

/// Normalizes a configured Windows key name.
pub fn normalize_windows_key(raw: &str) -> Option<String> {
    normalize_key(raw, KeyPolicy::Windows)
}

fn normalize_key(raw: &str, policy: KeyPolicy) -> Option<String> {
    let key = raw.trim();
    if let Some(arrow) = policy.short_arrow_alias(key) {
        return Some(arrow.to_owned());
    }

    let normalized = match key {
        "Control" | "Ctrl" => "Control".to_owned(),
        "Alt" | "Option" => "Alt".to_owned(),
        "Shift" => "Shift".to_owned(),
        "Meta" | "Super" | "Command" => "Meta".to_owned(),
        "Esc" => "Escape".to_owned(),
        "Return" => "Enter".to_owned(),
        "PageUp" | "PageDown" | "Home" | "End" | "Delete" | "Backspace" | "Enter" | "Escape"
        | "Space" | "Tab" | "ArrowUp" | "ArrowDown" | "ArrowLeft" | "ArrowRight" => key.to_owned(),
        _ if policy.accepts_single_byte(key) => key.to_ascii_uppercase(),
        _ if is_function_key(key, policy.max_function_key()) => key.to_ascii_uppercase(),
        _ => return None,
    };
    Some(normalized)
}

impl KeyPolicy {
    fn short_arrow_alias(self, key: &str) -> Option<&'static str> {
        match (self, key) {
            (Self::Windows, "Up") => Some("ArrowUp"),
            (Self::Windows, "Down") => Some("ArrowDown"),
            (Self::Windows, "Left") => Some("ArrowLeft"),
            (Self::Windows, "Right") => Some("ArrowRight"),
            _ => None,
        }
    }

    fn accepts_single_byte(self, key: &str) -> bool {
        if key.len() != 1 {
            return false;
        }
        match self {
            Self::Macos => key.as_bytes()[0].is_ascii_alphanumeric(),
            Self::Windows => true,
        }
    }

    const fn max_function_key(self) -> u8 {
        match self {
            Self::Macos => 20,
            Self::Windows => 24,
        }
    }
}

fn is_function_key(key: &str, max: u8) -> bool {
    let Some(number) = key.strip_prefix('F') else {
        return false;
    };
    number
        .parse::<u8>()
        .is_ok_and(|number| (1..=max).contains(&number))
}

#[cfg(test)]
mod key_tests {
    use super::{normalize_macos_key, normalize_windows_key};

    #[test]
    fn normalizes_the_macos_key_corpus() {
        let accepted = [
            ("  Control\t", "Control"),
            ("Ctrl", "Control"),
            ("Alt", "Alt"),
            ("Option", "Alt"),
            ("Shift", "Shift"),
            ("Meta", "Meta"),
            ("Super", "Meta"),
            ("Command", "Meta"),
            ("Esc", "Escape"),
            ("Return", "Enter"),
            ("PageUp", "PageUp"),
            ("PageDown", "PageDown"),
            ("Home", "Home"),
            ("End", "End"),
            ("Delete", "Delete"),
            ("Backspace", "Backspace"),
            ("Enter", "Enter"),
            ("Escape", "Escape"),
            ("Space", "Space"),
            ("Tab", "Tab"),
            ("ArrowUp", "ArrowUp"),
            ("ArrowDown", "ArrowDown"),
            ("ArrowLeft", "ArrowLeft"),
            ("ArrowRight", "ArrowRight"),
            (" a ", "A"),
            ("Z", "Z"),
            ("7", "7"),
            ("F1", "F1"),
            ("F01", "F01"),
            (" F20 ", "F20"),
        ];
        for (raw, expected) in accepted {
            assert_eq!(
                normalize_macos_key(raw).as_deref(),
                Some(expected),
                "unexpected macOS normalization for {raw:?}",
            );
        }

        for rejected in [
            "", " \t", "Unknown", "control", "ctrl", "esc", "return", "option", "super", "command",
            "arrowup", "!", "/", "é", "Page Up", "F0", "F21", "F24", "f1", "Up", "Down", "Left",
            "Right",
        ] {
            assert_eq!(
                normalize_macos_key(rejected),
                None,
                "macOS unexpectedly accepted {rejected:?}",
            );
        }
    }

    #[test]
    fn normalizes_the_windows_key_corpus() {
        let accepted = [
            ("  Control\t", "Control"),
            ("Ctrl", "Control"),
            ("Alt", "Alt"),
            ("Option", "Alt"),
            ("Shift", "Shift"),
            ("Meta", "Meta"),
            ("Super", "Meta"),
            ("Command", "Meta"),
            ("Esc", "Escape"),
            ("Return", "Enter"),
            ("PageUp", "PageUp"),
            ("PageDown", "PageDown"),
            ("Home", "Home"),
            ("End", "End"),
            ("Delete", "Delete"),
            ("Backspace", "Backspace"),
            ("Enter", "Enter"),
            ("Escape", "Escape"),
            ("Space", "Space"),
            ("Tab", "Tab"),
            ("ArrowUp", "ArrowUp"),
            ("ArrowDown", "ArrowDown"),
            ("ArrowLeft", "ArrowLeft"),
            ("ArrowRight", "ArrowRight"),
            ("Up", "ArrowUp"),
            ("Down", "ArrowDown"),
            ("Left", "ArrowLeft"),
            ("Right", "ArrowRight"),
            (" a ", "A"),
            ("Z", "Z"),
            ("7", "7"),
            ("!", "!"),
            ("/", "/"),
            ("F1", "F1"),
            (" F24 ", "F24"),
        ];
        for (raw, expected) in accepted {
            assert_eq!(
                normalize_windows_key(raw).as_deref(),
                Some(expected),
                "unexpected Windows normalization for {raw:?}",
            );
        }

        for rejected in [
            "", " \t", "Unknown", "control", "ctrl", "esc", "return", "option", "super", "command",
            "arrowup", "é", "Page Up", "F0", "F25", "f1",
        ] {
            assert_eq!(
                normalize_windows_key(rejected),
                None,
                "Windows unexpectedly accepted {rejected:?}",
            );
        }
    }
}
