#version 330 core
in vec2 uv;
out vec4 fragColor;
uniform float u_time;
uniform float u_bass;
uniform sampler2D u_text;
void main() {
    vec2 p = (uv - 0.5) * vec2(1.7777778, 1.0);
    float t = u_time * 0.20;
    float pulse = 0.75 + 0.45 * u_bass;
    vec2 a = p - vec2(0.30 * sin(t), 0.20 * cos(t * 0.8));
    vec2 b = p - vec2(-0.45 * cos(t * 0.7), 0.20 * sin(t));
    vec2 c = p - vec2(0.35 * cos(t * 0.5 + 2.0), -0.32);
    float ga = exp(-dot(a,a) * (2.8 / pulse));
    float gb = exp(-dot(b,b) * (3.4 / pulse));
    float gc = exp(-dot(c,c) * 4.0);
    vec3 col = vec3(0.012, 0.014, 0.040)
        + ga * vec3(0.12, 0.16, 0.40)
        + gb * vec3(0.24, 0.045, 0.22)
        + gc * vec3(0.025, 0.19, 0.22);
    col *= 0.88 + 0.12 * cos(length(p) * 6.0 - t * 1.8);
    col = pow(max(col, 0.0), vec3(0.88));
    vec4 label = texture(u_text, uv);
    col = mix(col, label.rgb, label.a);
    fragColor = vec4(col, 1.0);
}
