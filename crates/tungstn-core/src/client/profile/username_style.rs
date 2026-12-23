//! The public username-style contract. Reads are tolerant; writes are strict.
use serde_json::{Value, json};
use tungstn_ipc_types::{
    UsernameAnimation, UsernameFont, UsernamePaint, UsernameStyle, UsernameStyleState,
};

use crate::error::{CoreError, Result};

pub(super) const KEY: &str = "chat.tungstn.username_style";
const MAX_BYTES: usize = 2048;

fn color(value: &str) -> bool {
    value.len() == 7
        && value.starts_with('#')
        && value.as_bytes()[1..].iter().all(u8::is_ascii_hexdigit)
}

pub(super) fn validate(mut style: UsernameStyle) -> Result<Option<UsernameStyle>> {
    let invalid = || CoreError::InvalidUsernameStyle("Invalid username style choices");
    if serde_json::to_vec(&style)?.len() > MAX_BYTES {
        return Err(CoreError::InvalidUsernameStyle(
            "Username style exceeds 2,048 bytes",
        ));
    }
    if style.version != 1 {
        return Err(invalid());
    }
    if let Some(colors) = &mut style.hover_colors {
        if !(1..=2).contains(&colors.len()) || !colors.iter().all(|value| color(value)) {
            return Err(invalid());
        }
        colors
            .iter_mut()
            .for_each(|value| value.make_ascii_uppercase());
    }
    if style.hover.is_none() {
        style.hover_colors = None;
    }
    match &mut style.paint {
        UsernamePaint::Default => {}
        UsernamePaint::Solid { color: value } => {
            if !color(value) {
                return Err(invalid());
            }
            value.make_ascii_uppercase();
        }
        UsernamePaint::Gradient {
            colors,
            angle_deg,
            animation,
        } => {
            if !(2..=4).contains(&colors.len())
                || *angle_deg > 359
                || !colors.iter().all(|value| color(value))
            {
                return Err(invalid());
            }
            match animation {
                UsernameAnimation::None => {}
                UsernameAnimation::Shift { duration_ms, .. }
                | UsernameAnimation::LoopRight { duration_ms, .. }
                | UsernameAnimation::LoopLeft { duration_ms, .. }
                | UsernameAnimation::RadialOut { duration_ms, .. }
                | UsernameAnimation::RadialIn { duration_ms, .. } => {
                    if ![4000, 6000, 10000].contains(duration_ms) {
                        return Err(invalid());
                    }
                }
            }
            colors
                .iter_mut()
                .for_each(|value| value.make_ascii_uppercase());
        }
    }
    Ok((style.font != UsernameFont::Default
        || style.paint != UsernamePaint::Default
        || style.hover.is_some())
    .then_some(style))
}

fn read_paint(value: &Value) -> UsernamePaint {
    // Explicit projection ignores unknown keys, including keys belonging to another variant.
    let projected = match value.get("kind").and_then(Value::as_str) {
        Some("solid") => json!({"kind": "solid", "color": value.get("color")}),
        Some("gradient") => {
            let animation = &value["animation"];
            let animation = if matches!(
                animation["kind"].as_str(),
                Some("shift" | "loop_right" | "loop_left" | "radial_out" | "radial_in")
            ) && matches!(
                animation["duration_ms"].as_u64(),
                Some(4000 | 6000 | 10000)
            ) && (animation["easing"].is_null()
                || matches!(
                    animation["easing"].as_str(),
                    Some("linear" | "ease_in" | "ease_out" | "ease_in_out")
                )) {
                json!({"kind": animation["kind"], "duration_ms": animation["duration_ms"], "easing": animation["easing"]})
            } else {
                json!({"kind": "none"})
            };
            json!({"kind": "gradient", "colors": value.get("colors"), "angle_deg": value.get("angle_deg"), "animation": animation})
        }
        _ => return UsernamePaint::Default,
    };
    let Ok(paint) = serde_json::from_value(projected) else {
        return UsernamePaint::Default;
    };
    // Non-default font keeps a default-paint result from canonicalizing to deletion.
    validate(UsernameStyle {
        version: 1,
        font: UsernameFont::Bungee,
        hover: None,
        hover_colors: None,
        paint,
    })
    .ok()
    .flatten()
    .map(|style| style.paint)
    .unwrap_or(UsernamePaint::Default)
}

pub(super) fn decode(value: Option<&Value>) -> (Option<UsernameStyle>, UsernameStyleState) {
    let Some(value) = value else {
        return (None, UsernameStyleState::Absent);
    };
    if !value.is_object() || serde_json::to_vec(value).map_or(true, |bytes| bytes.len() > MAX_BYTES)
    {
        return (None, UsernameStyleState::Invalid);
    }
    let Some(version) = value["version"].as_u64() else {
        return (None, UsernameStyleState::Invalid);
    };
    if version != 1 {
        return (None, UsernameStyleState::UnsupportedVersion);
    }
    let font = serde_json::from_value(value["font"].clone()).unwrap_or(UsernameFont::Default);
    let paint = read_paint(&value["paint"]);
    let hover = serde_json::from_value(value["hover"].clone()).ok();
    let hover_colors = value["hover_colors"]
        .as_array()
        .filter(|colors| hover.is_some() && (1..=2).contains(&colors.len()))
        .and_then(|colors| {
            colors
                .iter()
                .map(|value| {
                    value
                        .as_str()
                        .filter(|value| color(value))
                        .map(str::to_ascii_uppercase)
                })
                .collect()
        });
    (
        Some(UsernameStyle {
            version: 1,
            font,
            hover,
            hover_colors,
            paint,
        }),
        UsernameStyleState::Valid,
    )
}

#[cfg(test)]
mod tests;
