use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum UsernameFont {
    Default,
    Bungee,
    Bangers,
    #[serde(rename = "press_start_2p")]
    PressStart2p,
    RubikGlitch,
    RubikWetPaint,
    Creepster,
    PirataOne,
    Pacifico,
    Audiowide,
    Righteous,
    Kalam,
    Rye,
    BerkshireSwash,
    Fredoka,
    Monoton,
    Limelight,
    LilitaOne,
    RubikPuddles,
    RubikMoonrocks,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum UsernameAnimation {
    None,
    Shift {
        duration_ms: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(extend("default" = null))]
        easing: Option<UsernameEasing>,
    },
    LoopRight {
        duration_ms: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(extend("default" = null))]
        easing: Option<UsernameEasing>,
    },
    LoopLeft {
        duration_ms: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(extend("default" = null))]
        easing: Option<UsernameEasing>,
    },
    RadialOut {
        duration_ms: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(extend("default" = null))]
        easing: Option<UsernameEasing>,
    },
    RadialIn {
        duration_ms: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(extend("default" = null))]
        easing: Option<UsernameEasing>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum UsernameEasing {
    Linear,
    EaseIn,
    EaseOut,
    EaseInOut,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum UsernamePaint {
    Default,
    Solid {
        color: String,
    },
    Gradient {
        colors: Vec<String>,
        angle_deg: u16,
        animation: UsernameAnimation,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum UsernameHoverEffect {
    SoftGlow,
    ShineSweep,
    TinyLift,
    ColorEcho,
    SpringPop,
    PrismSnap,
    MicroTilt,
    SoftTextRoll,
    DimensionalRoll,
    LiquidFill,
    DiagonalColorWipe,
    DuotoneSplit,
}

/// Choices only: no CSS, paths, or presentation properties cross this boundary.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct UsernameStyle {
    pub version: u8,
    pub font: UsernameFont,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(extend("default" = null))]
    pub hover: Option<UsernameHoverEffect>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(extend("default" = null))]
    pub hover_colors: Option<Vec<String>>,
    pub paint: UsernamePaint,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum UsernameStyleState {
    Absent,
    Valid,
    Invalid,
    UnsupportedVersion,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct MemberCardBackground {
    pub version: u8,
    pub url: String,
    pub animated: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum MemberCardBackgroundState {
    Absent,
    Valid,
    Invalid,
    UnsupportedVersion,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ProfileFieldAccess {
    Editable,
    ReadOnly,
    Unsupported,
    Unknown,
}

/// Profile data for the currently logged-in user.
#[derive(Debug, Clone, Serialize, schemars::JsonSchema)]
pub struct MyProfile {
    pub user_id: String,
    pub device_id: Option<String>,
    pub display_name: Option<String>,
    pub avatar_url: Option<String>,
    pub banner_url: Option<String>,
    pub profile_status: Option<String>,
    pub profile_bio: Option<String>,
    pub username_style: Option<UsernameStyle>,
    pub username_style_state: UsernameStyleState,
    pub member_card_background: Option<MemberCardBackground>,
    pub member_card_background_state: MemberCardBackgroundState,
}

/// Profile data for any Matrix user (display name, avatar, and optional custom fields).
#[derive(Debug, Clone, Serialize, schemars::JsonSchema)]
pub struct UserProfile {
    pub user_id: String,
    pub display_name: Option<String>,
    pub avatar_url: Option<String>,
    pub banner_url: Option<String>,
    pub profile_status: Option<String>,
    pub profile_bio: Option<String>,
    pub username_style: Option<UsernameStyle>,
    pub username_style_state: UsernameStyleState,
    pub member_card_background: Option<MemberCardBackground>,
    pub member_card_background_state: MemberCardBackgroundState,
}

/// Support state for Matrix profile key-value fields on the active homeserver.
#[derive(Debug, Clone, Serialize, schemars::JsonSchema)]
pub struct ProfileFieldSupport {
    /// Compatibility summary; new consumers must use the key-specific states.
    pub profile_kv_supported: bool,
    pub username_style: ProfileFieldAccess,
    pub profile_status: ProfileFieldAccess,
    pub profile_bio: ProfileFieldAccess,
    pub profile_banner: ProfileFieldAccess,
    pub member_card_background: ProfileFieldAccess,
}
