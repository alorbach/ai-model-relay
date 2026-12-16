#version 330 core
in vec2 uv;
out vec4 fragColor;
uniform float u_time;
uniform float u_bass;
uniform float u_data[16];
uniform sampler2D u_tex0;
uniform sampler2D u_tex1;
uniform sampler2D u_tex2;
uniform sampler2D u_tex3;
uniform sampler2D u_tex4;
uniform sampler2D u_tex5;
uniform sampler2D u_tex6;
uniform sampler2D u_tex7;
void main() {
    if (uv.y < 0.1) {
        if (uv.x < 0.25) fragColor = vec4(u_data[0], u_data[1], u_data[2], u_data[3]);
        else if (uv.x < 0.5) fragColor = vec4(u_data[4], u_data[5], u_data[6], u_data[7]);
        else if (uv.x < 0.75) fragColor = vec4(u_data[8], u_data[9], u_data[10], u_data[11]);
        else fragColor = vec4(u_data[12], u_data[13], u_data[14], u_data[15]);
        return;
    }
    int i = int(floor(u_time)) % 8;
    vec4 c;
    if (i == 0) c = texture(u_tex0, uv);
    else if (i == 1) c = texture(u_tex1, uv);
    else if (i == 2) c = texture(u_tex2, uv);
    else if (i == 3) c = texture(u_tex3, uv);
    else if (i == 4) c = texture(u_tex4, uv);
    else if (i == 5) c = texture(u_tex5, uv);
    else if (i == 6) c = texture(u_tex6, uv);
    else c = texture(u_tex7, uv);
    fragColor = vec4(c.rgb * (0.75 + 0.25 * u_bass), 1.0);
}
