#version 330 core
in vec2 uv;
out vec4 fragColor;
uniform sampler2D u_scene_tex;

void main() {
    vec2 texel = 1.0 / vec2(textureSize(u_scene_tex, 0));
    vec4 scene = texture(u_scene_tex, uv);
    vec3 glow = vec3(0.0);
    for (int y = -1; y <= 1; ++y) {
        for (int x = -1; x <= 1; ++x) {
            vec2 sample_uv = clamp(uv + vec2(x, y) * texel * 2.0, vec2(0.0), vec2(1.0));
            glow += max(texture(u_scene_tex, sample_uv).rgb - vec3(0.7), vec3(0.0));
        }
    }
    fragColor = vec4(scene.rgb + glow * (0.35 / 9.0), scene.a);
}
