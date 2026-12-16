#version 330 core

in vec2 uv;
out vec4 fragColor;

uniform float u_time;
uniform float u_bass;
uniform vec2 u_resolution;
uniform int u_frame;
uniform sampler2D u_text;

const vec3 VIOLET = vec3(0.40, 0.045, 1.00);
const vec3 MINT = vec3(0.035, 1.00, 0.62);
const vec3 RED = vec3(1.00, 0.045, 0.16);

vec3 auroraCurtain(float radius, float angle, float time, float bass, float layer)
{
    // Corrugate three concentric sheets and offset their folds in depth.
    float fold = sin(3.0 * angle + 4.5 * radius - 0.68 * time + layer * 0.86);
    float ripple = sin(7.0 * angle - 7.0 * radius + 0.42 * time - layer * 1.4);
    float phase = radius * (3.60 + 0.48 * layer) - time * (0.35 + layer * 0.04)
        + 0.23 * layer + 0.12 * bass
        + smoothstep(0.025, 0.24, radius) * (0.38 * fold + 0.19 * ripple);
    float distanceToCrest = fract(phase + 0.5) - 0.5;

    // The thin crest sits within a thicker, one-sided body of light.
    float streak = 0.5 + 0.5 * sin(29.0 * angle + 12.0 * radius - 1.8 * time + layer * 3.2);
    float rays = 0.30 + 0.70 * streak * streak;
    float core = exp2(-430.0 * distanceToCrest * distanceToCrest);
    float haze = exp2(-abs(distanceToCrest) * mix(18.0, 7.0, step(0.0, distanceToCrest)));
    haze *= 1.0 - smoothstep(0.34, 0.5, abs(distanceToCrest));
    float energy = (0.32 + 0.68 * rays) * (0.55 + 0.40 * bass);

    float mint = smoothstep(-0.15, 0.94, sin(angle - 7.5 * radius + 0.44 * time + layer * 1.8));
    float red = smoothstep(0.30, 0.98, sin(2.0 * angle + 6.0 * radius - 0.37 * time - layer));
    vec3 hue = mix(mix(VIOLET, RED, red), MINT, mint);
    vec3 crest = mix(hue, vec3(0.66, 0.97, 1.0), 0.18 + 0.22 * bass);
    float fade = smoothstep(0.075, 0.29, radius) / (1.0 + 0.45 * radius);
    return fade * energy * (crest * core * (0.55 + 0.40 * bass) + hue * haze * 0.54);
}

float stars(vec2 p, float time)
{
    vec2 grid = p * 145.0;
    vec2 cell = floor(grid);
    float seed = fract(sin(dot(cell, vec2(127.1, 311.7))) * 43758.5453);
    vec2 center = 0.25 + 0.5 * fract(seed * vec2(37.2, 61.3));
    float point = 1.0 - smoothstep(0.03, 0.20, length(fract(grid) - center));
    return step(0.978, seed) * point * (0.60 + 0.40 * sin(1.7 * time + 75.0 * seed));
}

void main()
{
    float aspect = u_resolution.x / max(u_resolution.y, 1.0);
    vec2 p = (uv - vec2(0.5, 0.51)) * vec2(aspect, 1.0);
    float time = u_time;
    float bass = clamp(u_bass, 0.0, 1.0);
    vec2 field = p + 0.032 * vec2(sin(0.50 * time), cos(0.39 * time));
    field.y *= 1.15;
    float radius = length(field);
    float angle = atan(field.y, field.x + 0.00001);

    vec3 col = vec3(0.005, 0.003, 0.023);
    col += VIOLET * (0.063 + 0.057 * bass) * exp2(-3.3 * radius * radius);
    col += MINT * 0.033 * exp2(-7.0 * dot(field + vec2(0.57, 0.19), field + vec2(0.57, 0.19)));
    col += RED * 0.055 * exp2(-6.0 * dot(field - vec2(0.63, 0.22), field - vec2(0.63, 0.22)));
    col += auroraCurtain(radius, angle, time, bass, 0.0);
    col += 0.63 * auroraCurtain(radius, angle - 0.13, time, bass, 1.0);
    col += 0.40 * auroraCurtain(radius, angle + 0.28, time, bass, 2.0);
    col += vec3(0.56, 0.72, 1.00) * 0.24 * stars(p, time);

    // Keep the text area readable and preserve the original texture orientation.
    vec2 titleArea = (uv - vec2(0.5, 0.51)) * vec2(3.5, 9.0);
    col *= 1.0 - 0.46 * exp2(-dot(titleArea, titleArea));
    col = pow(1.0 - exp2(-1.9 * col), vec3(0.74));
    float dither = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))
                                            + float(u_frame % 4) * 0.247)) - 0.5;
    col = clamp(col + dither / 255.0, 0.0, 1.0);
    vec4 label = texture(u_text, uv);
    fragColor = vec4(mix(col, label.rgb, label.a), 1.0);
}
