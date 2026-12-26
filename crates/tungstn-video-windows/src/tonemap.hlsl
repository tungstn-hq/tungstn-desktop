// AOT-compiled to DXBC (vs_5_0 / ps_5_0) by build.rs; zero runtime shader compiler dependency.

cbuffer ToneMapConstants : register(b0) {
    float inv_sdr_white_scale;
    float peak_ratio;
    float inv_output_width;
    float inv_output_height;
    uint  tonemap_enabled;
    uint  downscale_4tap;
    uint  _pad0;
    uint  _pad1;
};

Texture2D<float4> src_tex : register(t0);
SamplerState lin_sampler : register(s0);

struct VsOut {
    float4 pos : SV_Position;
    float2 uv  : TEXCOORD0;
};

VsOut vs_main(uint id : SV_VertexID) {
    VsOut output;
    output.uv = float2((float)((id << 1) & 2), (float)(id & 2));
    output.pos = float4(output.uv * float2(2.0, -2.0) + float2(-1.0, 1.0), 0.0, 1.0);
    return output;
}

float4 ps_main(float4 pos : SV_Position, float2 uv : TEXCOORD0) : SV_Target {
    // 1. Linear-light sampling (4-tap symmetric bilinear average for >2x downscale, else 1-tap).
    float3 rgb;
    if (downscale_4tap != 0u) {
        float2 delta = float2(0.25 * inv_output_width, 0.25 * inv_output_height);
        float3 s0 = src_tex.Sample(lin_sampler, uv + float2(-delta.x, -delta.y)).rgb;
        float3 s1 = src_tex.Sample(lin_sampler, uv + float2( delta.x, -delta.y)).rgb;
        float3 s2 = src_tex.Sample(lin_sampler, uv + float2(-delta.x,  delta.y)).rgb;
        float3 s3 = src_tex.Sample(lin_sampler, uv + float2( delta.x,  delta.y)).rgb;
        rgb = 0.25 * (s0 + s1 + s2 + s3);
    } else {
        rgb = src_tex.Sample(lin_sampler, uv).rgb;
    }

    // 2. FP16 NaN/Inf guard via IEEE-754 exponent bits (immune to FXC X3577 / NaN elision).
    uint3 rgb_bits = asuint(rgb);
    rgb = ((rgb_bits & 0x7f800000u) == 0x7f800000u) ? float3(0.0, 0.0, 0.0) : rgb;

    // 3. SDR white normalization.
    float3 c = rgb * inv_sdr_white_scale;

    // 4. Luminance-preserving Rec.709 gamut compression for negative scRGB channels
    //    (active for both HDR and WideColorSdr).
    float y = dot(c, float3(0.2126, 0.7152, 0.0722));
    if (y <= 0.0) {
        c = float3(0.0, 0.0, 0.0);
    } else {
        float min_c = min(c.r, min(c.g, c.b));
        if (min_c < 0.0) {
            float t = y / (y - min_c);
            c = lerp(float3(y, y, y), c, t);
        }
    }

    // 5. MaxRGB C1 perceptual shoulder & highlight-only desaturation (HDR only).
    static const float K_LIN = 0.81;
    static const float K_V = 0.9085;
    static const float H_V = 0.0915;

    float m = max(c.r, max(c.g, c.b));
    float m_out = m;
    if (tonemap_enabled != 0u && m > K_LIN) {
        float v = pow(max(m, 1e-6), 1.0 / 2.2);
        float dv = max(v - K_V, 0.0);
        float v_out = K_V + H_V * (dv / (H_V + dv));
        m_out = pow(max(v_out, 1e-6), 2.2);
        c *= (m_out / m);
        if (m > 1.0) {
            float y_out = dot(c, float3(0.2126, 0.7152, 0.0722));
            float desat = saturate((m - 1.0) / max(peak_ratio - 1.0, 2.0)) * 0.35;
            c = lerp(c, float3(y_out, y_out, y_out), desat);
        }
    }

    // 6. Exact piecewise sRGB OETF + shoulder-only spatially static IGN dither.
    c = saturate(c);
    float3 lo = c * 12.92;
    float3 hi = 1.055 * pow(max(c, 1e-6), 1.0 / 2.4) - 0.055;
    float3 srgb = lerp(lo, hi, step(0.0031308, c));
    if (tonemap_enabled != 0u && m > K_LIN && m_out < 0.998) {
        float ign = frac(52.9829189 * frac(dot(pos.xy, float2(0.06711056, 0.00583715))));
        srgb = saturate(srgb + (ign - 0.5) / 255.0);
    }
    return float4(srgb, 1.0);
}
