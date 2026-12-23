#!/usr/bin/env python3
"""
Deterministic, non-destructive perceptual mascot recolorer for Tungstn Desktop.

Adapts the skin-safe OKLab/HSV pipeline from `tungstn-web/scripts/recolor-mascot.py`
to generate all 7 theme-matched 1024x1536 RGBA WebP mascot variants from the
untouched `desktop/assets/mascott/tungstn-T.png` master while keeping 100% of
warm skin tones, blush, lips, skin shadows, and neutral whites/blacks untouched
(`skin_max_diff_255 == 0.0`).
"""

from __future__ import annotations

import argparse
from dataclasses import dataclass
from pathlib import Path

import numpy as np
from PIL import Image

DESKTOP_DIR = Path(__file__).resolve().parent.parent
MASCOT_DIR = DESKTOP_DIR / "assets" / "mascott"
SOURCE_MASCOT = MASCOT_DIR / "tungstn-T.png"

SRC_HUE_KNOTS = np.array(
    [150.0, 180.0, 200.0, 220.0, 240.0, 254.0, 268.0, 284.0, 315.0],
    dtype=np.float32,
)


@dataclass(frozen=True)
class ThemeRecolorProfile:
    """Parameterized perceptual recoloring profile for a desktop theme preset."""

    id: str
    label: str
    dst_knots: tuple[float, ...]
    dark_hue: float
    dark_pull: float = 0.72
    vertical_hue_shift: float = 0.0
    # Saturation multipliers
    mid_sat_scale: float = 1.0
    dark_sat_scale: float = 1.0
    accent_sat_scale: float = 0.92
    # OKLab lightness blending & luminous lift
    cand_l_weight: float = 0.06
    highlight_l_lift: float = 0.03
    shadow_l_shift: float = 0.0
    # Optional smoothstep gates for shadow/fabric separation & luminous lift
    # (defaults match the baseline tungstn-web/general profiles identically)
    dark_v_lo: float = 0.32
    dark_v_hi: float = 0.62
    dark_h_lo: float = 235.0
    dark_h_hi: float = 250.0
    dark_body_v_lo: float = 0.28
    dark_body_v_hi: float = 0.62
    highlight_l_lo: float = 0.55
    # Exact tungstn-web Frutiger Aero mode vs general themed curve mode
    exact_tungstn_aero: bool = False
    # Pitch OLED obsidian-vs-electric accent separation mode
    oled_stealth_mode: bool = False

    @property
    def output_filename(self) -> str:
        return f"tungstn-T-{self.id}.webp"


THEME_PROFILES: tuple[ThemeRecolorProfile, ...] = (
    # 1. Tungstn — exact tungstn-web `recolor_tungstn_aero` output
    ThemeRecolorProfile(
        id="tungstn",
        label="Tungstn",
        dst_knots=(158.0, 165.0, 178.0, 215.0, 220.0, 206.0, 188.0, 170.0, 166.0),
        dark_hue=218.0,
        dark_pull=0.72,
        vertical_hue_shift=-6.0,
        exact_tungstn_aero=True,
    ),
    # 2. Glacier — arctic steel-blue shadows -> glacial cerulean -> crisp frost-cyan/ice-blue
    #    Noticeably frostier, crisper, and icier than Tungstn with zero emerald/green shift.
    ThemeRecolorProfile(
        id="glacier",
        label="Glacier",
        dst_knots=(192.0, 193.0, 196.0, 204.0, 210.0, 202.0, 197.0, 193.0, 192.0),
        dark_hue=211.0,
        dark_pull=0.78,
        vertical_hue_shift=-2.0,
        mid_sat_scale=0.68,
        dark_sat_scale=0.58,
        accent_sat_scale=0.62,
        cand_l_weight=0.16,
        highlight_l_lift=0.075,
    ),
    # 3. Forest Moss — deep pine-forest shadows -> botanical moss-emerald -> fresh mint-sage
    ThemeRecolorProfile(
        id="moss",
        label="Forest Moss",
        dst_knots=(158.0, 157.0, 151.0, 141.0, 152.0, 141.0, 148.0, 157.0, 160.0),
        dark_hue=155.0,
        dark_pull=0.78,
        vertical_hue_shift=5.0,
        mid_sat_scale=0.74,
        dark_sat_scale=0.68,
        accent_sat_scale=0.68,
        cand_l_weight=0.14,
        highlight_l_lift=0.06,
    ),
    # 4. Ember — volcanic charcoal-crimson fabric -> fiery vermilion/copper -> luminous solar gold
    #    Continuous signed/unwrapped degrees (-4..45) avoid wrap jumps across 0/360 deg.
    ThemeRecolorProfile(
        id="ember",
        label="Ember",
        dst_knots=(46.0, 45.0, 40.0, 15.0, 7.0, 22.0, 35.0, 44.0, 45.0),
        dark_hue=-4.0,
        dark_pull=0.86,
        vertical_hue_shift=2.0,
        mid_sat_scale=0.98,
        dark_sat_scale=0.36,
        accent_sat_scale=0.90,
        cand_l_weight=0.25,
        highlight_l_lift=0.12,
        shadow_l_shift=-0.05,
        dark_v_lo=0.46,
        dark_v_hi=0.74,
        dark_h_lo=224.0,
        dark_h_hi=240.0,
        dark_body_v_lo=0.44,
        dark_body_v_hi=0.72,
        highlight_l_lo=0.42,
    ),
    # 5. Amethyst — midnight plum-indigo shadows -> royal amethyst-violet -> orchid-lavender + cyan/periwinkle trim
    ThemeRecolorProfile(
        id="amethyst",
        label="Amethyst",
        dst_knots=(192.0, 196.0, 208.0, 266.0, 268.0, 276.0, 284.0, 291.0, 294.0),
        dark_hue=262.0,
        dark_pull=0.74,
        vertical_hue_shift=5.0,
        mid_sat_scale=0.96,
        dark_sat_scale=0.90,
        accent_sat_scale=0.88,
        cand_l_weight=0.10,
        highlight_l_lift=0.04,
    ),
    # 6. Rosewood (sakura) — midnight blackberry-plum fabric -> velvet ruby-rosewood -> airy sakura-coral & warm rose-gold
    #    Continuous unwrapped degrees (304..372) sweep cleanly across 360 deg into luminous sakura-blossom/rose-gold.
    ThemeRecolorProfile(
        id="sakura",
        label="Rosewood",
        dst_knots=(372.0, 370.0, 364.0, 344.0, 330.0, 343.0, 356.0, 364.0, 368.0),
        dark_hue=304.0,
        dark_pull=0.86,
        vertical_hue_shift=3.0,
        mid_sat_scale=0.92,
        dark_sat_scale=0.42,
        accent_sat_scale=0.56,
        cand_l_weight=0.24,
        highlight_l_lift=0.14,
        shadow_l_shift=-0.045,
        dark_v_lo=0.46,
        dark_v_hi=0.74,
        dark_h_lo=224.0,
        dark_h_hi=240.0,
        dark_body_v_lo=0.44,
        dark_body_v_hi=0.72,
        highlight_l_lo=0.42,
    ),
    # 7. Pitch OLED — ultra-deep obsidian/charcoal-graphite fabric & hair + crisp electric sky-blue highlights
    ThemeRecolorProfile(
        id="oled",
        label="Pitch OLED",
        dst_knots=(202.0, 204.0, 207.0, 212.0, 222.0, 214.0, 207.0, 203.0, 202.0),
        dark_hue=224.0,
        dark_pull=0.82,
        vertical_hue_shift=-4.0,
        mid_sat_scale=0.20,
        dark_sat_scale=0.12,
        accent_sat_scale=0.96,
        cand_l_weight=0.08,
        highlight_l_lift=0.05,
        shadow_l_shift=-0.06,
        oled_stealth_mode=True,
    ),
)

PROFILE_BY_ID: dict[str, ThemeRecolorProfile] = {p.id: p for p in THEME_PROFILES}


def srgb_to_linear(c: np.ndarray) -> np.ndarray:
    return np.where(c <= 0.04045, c / 12.92, np.power((c + 0.055) / 1.055, 2.4))


def linear_to_srgb(c: np.ndarray) -> np.ndarray:
    c = np.clip(c, 0.0, 1.0)
    return np.where(c <= 0.0031308, c * 12.92, 1.055 * np.power(c, 1.0 / 2.4) - 0.055)


def linear_srgb_to_oklab(rgb: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    r, g, b = rgb[..., 0], rgb[..., 1], rgb[..., 2]
    l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b
    m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b
    s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b

    l_ = np.cbrt(np.maximum(l, 0.0))
    m_ = np.cbrt(np.maximum(m, 0.0))
    s_ = np.cbrt(np.maximum(s, 0.0))

    L = 0.2104542553 * l_ + 0.7936177850 * m_ - 0.0040720468 * s_
    a = 1.9779984951 * l_ - 2.4285922050 * m_ + 0.4505937099 * s_
    b_ = 0.0259040371 * l_ + 0.7827717662 * m_ - 0.8086757660 * s_
    return L, a, b_


def oklab_to_linear_srgb(L: np.ndarray, a: np.ndarray, b_: np.ndarray) -> np.ndarray:
    l_ = L + 0.3963377774 * a + 0.2158037573 * b_
    m_ = L - 0.1055613458 * a - 0.0638541728 * b_
    s_ = L - 0.0894841775 * a - 1.2914855480 * b_

    l = l_ * l_ * l_
    m = m_ * m_ * m_
    s = s_ * s_ * s_

    r = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s
    g = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s
    b = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s
    return np.stack([r, g, b], axis=-1)


def smoothstep(edge0: float, edge1: float, x: np.ndarray) -> np.ndarray:
    t = np.clip((x - edge0) / (edge1 - edge0), 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def rgb_to_hsv(rgb: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    r, g, b = rgb[..., 0], rgb[..., 1], rgb[..., 2]
    cmax = np.maximum(np.maximum(r, g), b)
    cmin = np.minimum(np.minimum(r, g), b)
    delta = cmax - cmin

    sat = np.where(cmax > 1e-6, delta / np.maximum(cmax, 1e-6), 0.0)
    hue = np.zeros_like(cmax)
    nz = delta > 1e-5
    mr = nz & (cmax == r)
    mg = nz & (cmax == g)
    mb = nz & (cmax == b)
    hue[mr] = 60.0 * (((g[mr] - b[mr]) / delta[mr]) % 6.0)
    hue[mg] = 60.0 * (((b[mg] - r[mg]) / delta[mg]) + 2.0)
    hue[mb] = 60.0 * (((r[mb] - g[mb]) / delta[mb]) + 4.0)
    return hue % 360.0, sat, cmax


def hsv_to_rgb(h: np.ndarray, s: np.ndarray, v: np.ndarray) -> np.ndarray:
    h6 = (h % 360.0) / 60.0
    c = v * s
    x = c * (1.0 - np.abs((h6 % 2.0) - 1.0))
    m = v - c

    i = np.floor(h6).astype(np.int32) % 6
    r = np.where(i == 0, c, np.where(i == 1, x, np.where(i == 4, x, np.where(i == 5, c, 0.0))))
    g = np.where(i == 0, x, np.where((i == 1) | (i == 2), c, np.where(i == 3, x, 0.0)))
    b = np.where(i == 2, x, np.where((i == 3) | (i == 4), c, np.where(i == 5, x, 0.0)))
    return np.stack([r + m, g + m, b + m], axis=-1)


def compute_skin_safe_cool_mask(
    rgb: np.ndarray,
    alpha: np.ndarray,
    h: np.ndarray,
    s: np.ndarray,
    v: np.ndarray,
    has_alpha: bool = True,
) -> np.ndarray:
    """
    Exact `tungstn-web` cool-zone mask.

    Warm skin, blush, lips, and warm skin shadows live in 325..360 or 0..55 deg
    with r > g >= b and receive mask == 0.0 identically. Neutral whites, grays,
    and dark lineart are excluded via saturation and value gates.
    """
    r, g, b = rgb[..., 0], rgb[..., 1], rgb[..., 2]

    hue_in = smoothstep(155.0, 174.0, h) * (1.0 - smoothstep(300.0, 318.0, h))
    cool_blue_cyan = smoothstep(0.015, 0.085, np.maximum(b, g * 0.96) - r)

    # Catch magenta-violet hair strands & bottom eye crescents (280..312 deg) where b >> g
    # while staying identically 0.0 on warm peach skin & cheek blush (where g >= b and r >> b)
    violet_tail = (
        smoothstep(262.0, 280.0, h)
        * (1.0 - smoothstep(302.0, 316.0, h))
        * smoothstep(0.04, 0.14, b - g)
        * smoothstep(-0.14, -0.02, b - r * 0.96)
    )
    cool_dom = np.maximum(cool_blue_cyan, violet_tail)

    sat_gate = smoothstep(0.06, 0.16, s)
    val_gate = smoothstep(0.05, 0.14, v)

    mask = hue_in * cool_dom * sat_gate * val_gate
    if has_alpha:
        mask = mask * smoothstep(0.02, 0.15, alpha)
    return mask


def recolor_mascot(
    img: Image.Image,
    profile: ThemeRecolorProfile,
) -> tuple[Image.Image, dict[str, float]]:
    """
    Recolor cool indigo/purple/violet/cyan regions of the mascot into `profile`
    while strictly preserving warm skin tones (`skin_max_diff_255 == 0.0`) and
    perceptual OKLab lightness depth.
    """
    has_alpha = img.mode in ("RGBA", "LA")
    rgba = np.array(img.convert("RGBA"), dtype=np.float32) / 255.0
    rgb = rgba[..., :3]
    alpha = rgba[..., 3]

    h, s, v = rgb_to_hsv(rgb)
    mask = compute_skin_safe_cool_mask(rgb, alpha, h, s, v, has_alpha=has_alpha)

    # 1. Piecewise artistic hue curve
    dst_knots = np.array(profile.dst_knots, dtype=np.float32)
    target_h = np.interp(h, SRC_HUE_KNOTS, dst_knots)

    # Value-aware shadow anchor keeps dark fabric/upper-stocking folds rich & anchored
    dark_indigo = (1.0 - smoothstep(profile.dark_v_lo, profile.dark_v_hi, v)) * smoothstep(
        profile.dark_h_lo, profile.dark_h_hi, h
    )
    target_h = target_h + dark_indigo * (profile.dark_hue - target_h) * profile.dark_pull

    # Subtle vertical gradient harmony on bright lower-body glows vs upper crown
    H_img = rgb.shape[0]
    y_norm = np.linspace(0.0, 1.0, H_img, dtype=np.float32)[:, None]
    bright_accent = smoothstep(0.48, 0.84, v) * smoothstep(245.0, 268.0, h)
    target_h = target_h + bright_accent * (profile.vertical_hue_shift * y_norm)

    # 2. Saturation & luminous accent shaping
    if profile.exact_tungstn_aero:
        # Exact `tungstn-web` Frutiger Aero saturation and lift formulation
        in_mint = 1.0 - smoothstep(168.0, 198.0, target_h)
        target_s = np.clip(s * (1.0 - 0.08 * in_mint + 0.04 * (1.0 - in_mint)), 0.0, 1.0)
        accent_weight = in_mint
        shadow_weight = np.zeros_like(v)
    elif profile.oled_stealth_mode:
        # Pitch OLED: separate stealth obsidian-graphite body from glowing electric sky-blue accents
        cyan_trim = 1.0 - smoothstep(200.0, 216.0, h)
        violet_glow = smoothstep(254.0, 268.0, h) * smoothstep(0.48, 0.78, v)
        bright_facet = smoothstep(0.75, 0.94, v) * smoothstep(0.32, 0.62, s)
        accent_weight = np.clip(
            np.maximum(np.maximum(cyan_trim, violet_glow), bright_facet * 0.78),
            0.0,
            1.0,
        )
        dark_body = 1.0 - smoothstep(0.28, 0.68, v)
        body_sat_scale = (
            profile.mid_sat_scale * (1.0 - dark_body) + profile.dark_sat_scale * dark_body
        )
        sat_scale = body_sat_scale * (1.0 - accent_weight) + profile.accent_sat_scale * accent_weight
        target_s = np.clip(s * sat_scale, 0.0, 1.0)
        shadow_weight = 1.0 - accent_weight
    else:
        # General theme curves: smoothly modulate saturation across dark shadows, midtones, and bright accents
        cyan_trim = 1.0 - smoothstep(198.0, 214.0, h)
        violet_glow = smoothstep(254.0, 272.0, h) * smoothstep(0.55, 0.85, v)
        accent_weight = np.clip(np.maximum(cyan_trim, violet_glow), 0.0, 1.0)
        dark_body = 1.0 - smoothstep(profile.dark_body_v_lo, profile.dark_body_v_hi, v)
        body_sat_scale = (
            profile.mid_sat_scale * (1.0 - dark_body) + profile.dark_sat_scale * dark_body
        )
        sat_scale = body_sat_scale * (1.0 - accent_weight) + profile.accent_sat_scale * accent_weight
        target_s = np.clip(s * sat_scale, 0.0, 1.0)
        shadow_weight = dark_body * (1.0 - accent_weight)

    cand_rgb = hsv_to_rgb(target_h % 360.0, target_s, v)

    # 3. OKLab perceptual lightness preservation + soft gamut clamping
    orig_lin = srgb_to_linear(rgb)
    cand_lin = srgb_to_linear(cand_rgb)
    orig_L, _, _ = linear_srgb_to_oklab(orig_lin)
    cand_L, cand_a, cand_b = linear_srgb_to_oklab(cand_lin)

    l_lift = profile.highlight_l_lift * accent_weight * smoothstep(profile.highlight_l_lo, 0.90, orig_L)
    if profile.shadow_l_shift != 0.0:
        # Apply subtle obsidian shadow deepening only across mid-dark folds so lineart isn't crushed
        l_dark = (
            profile.shadow_l_shift
            * shadow_weight
            * smoothstep(0.10, 0.34, orig_L)
            * (1.0 - smoothstep(0.68, 0.92, orig_L))
        )
    else:
        l_dark = 0.0

    matched_L = np.clip(
        orig_L * (1.0 - profile.cand_l_weight) + cand_L * profile.cand_l_weight + l_lift + l_dark,
        0.0,
        1.0,
    )

    recolored_lin = oklab_to_linear_srgb(matched_L, cand_a, cand_b)
    oog = (recolored_lin.min(axis=-1) < 0.0) | (recolored_lin.max(axis=-1) > 1.0)
    if np.any(oog):
        gamut_scales = (
            (0.90, 0.80, 0.68, 0.55)
            if profile.exact_tungstn_aero
            else (0.92, 0.84, 0.74, 0.62, 0.50, 0.38)
        )
        for scale in gamut_scales:
            if not np.any(oog):
                break
            recolored_lin[oog] = oklab_to_linear_srgb(
                matched_L[oog], cand_a[oog] * scale, cand_b[oog] * scale
            )
            oog = (recolored_lin.min(axis=-1) < 0.0) | (recolored_lin.max(axis=-1) > 1.0)

    recolored_rgb = linear_to_srgb(np.clip(recolored_lin, 0.0, 1.0))

    # Blend smoothly using our skin-safe mask
    m3 = mask[..., None]
    out_rgb = rgb * (1.0 - m3) + recolored_rgb * m3

    # Strict skin-safety audit stats (warm hues 335..360 or 0..35, sat > 0.08, opaque)
    skin_zone = ((h >= 335.0) | (h <= 35.0)) & (s > 0.08) & (alpha > 0.5)
    skin_max_diff = (
        float(np.max(np.abs(out_rgb[skin_zone] - rgb[skin_zone])) * 255.0)
        if np.any(skin_zone)
        else 0.0
    )
    skin_mean_diff = (
        float(np.mean(np.abs(out_rgb[skin_zone] - rgb[skin_zone])) * 255.0)
        if np.any(skin_zone)
        else 0.0
    )
    recolored_pct = (
        float(np.mean(mask[alpha > 0.5] > 0.2) * 100.0) if np.any(alpha > 0.5) else 0.0
    )

    out_rgba = np.concatenate([out_rgb, alpha[..., None]], axis=-1)
    out_u8 = np.clip(np.round(out_rgba * 255.0), 0, 255).astype(np.uint8)
    out_img = Image.fromarray(out_u8, mode="RGBA")
    if not has_alpha:
        out_img = out_img.convert("RGB")

    return out_img, {
        "skin_max_diff_255": round(skin_max_diff, 4),
        "skin_mean_diff_255": round(skin_mean_diff, 5),
        "recolored_pct": round(recolored_pct, 1),
    }


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Generate all 7 skin-safe theme-matched Tungstn mascot WebP variants."
    )
    parser.add_argument(
        "--themes",
        nargs="+",
        choices=list(PROFILE_BY_ID.keys()),
        default=list(PROFILE_BY_ID.keys()),
        help="Subset of theme IDs to generate (defaults to all 7).",
    )
    return parser.parse_args()


def main() -> None:
    args = parse_args()
    if not SOURCE_MASCOT.is_file():
        raise FileNotFoundError(f"Master mascot PNG not found: {SOURCE_MASCOT}")

    src_img = Image.open(SOURCE_MASCOT)
    if src_img.size != (1024, 1536) or src_img.mode != "RGBA":
        raise ValueError(
            f"Expected 1024x1536 RGBA master image, got {src_img.size} {src_img.mode}"
        )

    print(f"Master: {SOURCE_MASCOT.name} ({src_img.width}x{src_img.height} {src_img.mode})")
    print(
        f"{'Filename':28s} {'Size':>9s} {'Recolored':>10s} "
        f"{'skin_delta_max':>15s} {'skin_delta_mean':>16s}"
    )
    print("-" * 82)

    for theme_id in args.themes:
        profile = PROFILE_BY_ID[theme_id]
        out_img, stats = recolor_mascot(src_img, profile)

        assert stats["skin_max_diff_255"] == 0.0, (
            f"Skin-safety violation for {profile.id}: "
            f"skin_max_diff_255={stats['skin_max_diff_255']}"
        )

        out_path = MASCOT_DIR / profile.output_filename
        out_img.save(out_path, format="WEBP", quality=90, method=6)
        size_kb = out_path.stat().st_size / 1024.0

        print(
            f"{profile.output_filename:28s} {size_kb:7.1f}KB "
            f"{stats['recolored_pct']:9.1f}% "
            f"{stats['skin_max_diff_255']:15.4f} {stats['skin_mean_diff_255']:16.5f}"
        )


if __name__ == "__main__":
    main()
