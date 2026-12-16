using System.Diagnostics;
using System.Text;

namespace GlVideo;

internal sealed unsafe class Renderer
{
    private const uint ArrayBuffer = 0x8892;
    private const uint PixelPackBuffer = 0x88EB;
    private const uint Framebuffer = 0x8D40;
    private const uint Renderbuffer = 0x8D41;
    private const uint ColorAttachment0 = 0x8CE0;
    private const uint Texture2D = 0x0DE1;
    private const uint UnsignedByte = 0x1401;
    private const uint Rgb = 0x1907;
    private const uint Rgba = 0x1908;

    private readonly Gl gl = new();
    private readonly int width;
    private readonly int height;
    private readonly int frameBytes;
    private readonly uint[] readbacks = new uint[3];
    private readonly int timeUniform;
    private readonly int bassUniform;
    private readonly int frameUniform = -1;
    private readonly bool customShader;

    internal Renderer(int width, int height, byte[] text, byte[]? fragmentSource)
    {
        this.width = width;
        this.height = height;
        frameBytes = width * height * 3;
        customShader = fragmentSource is not null;

        uint program = LinkProgram(fragmentSource);
        gl.UseProgram(program);
        timeUniform = GetLocation(program, "u_time\0"u8, gl.GetUniformLocation, required: !customShader);
        bassUniform = GetLocation(program, "u_bass\0"u8, gl.GetUniformLocation, required: !customShader);
        gl.Uniform1i(GetLocation(program, "u_text\0"u8, gl.GetUniformLocation, required: !customShader), 0);
        if (customShader)
        {
            frameUniform = GetLocation(program, "u_frame\0"u8, gl.GetUniformLocation, required: false);
            gl.Uniform2f(GetLocation(program, "u_resolution\0"u8, gl.GetUniformLocation, required: false), width, height);
        }
        CreateVertices((uint)GetLocation(program, "in_pos\0"u8, gl.GetAttribLocation));
        CreateTarget();
        UploadText(text);

        fixed (uint* names = readbacks)
            gl.GenBuffers(readbacks.Length, names);
        foreach (uint name in readbacks)
        {
            gl.BindBuffer(PixelPackBuffer, name);
            gl.BufferData(PixelPackBuffer, frameBytes, null, 0x88E1); // GL_STREAM_READ
        }
        Gl.glPixelStorei(0x0D05, 1); // GL_PACK_ALIGNMENT
        CheckError("setting up the renderer");
    }

    internal void Render(float[] bass, int fps, Stream output)
    {
        long renderTicks = 0;
        long start = Stopwatch.GetTimestamp();
        int nextFrame = 0;
        Console.Error.WriteLine($"PROGRESS 0/{bass.Length}");
        for (int frame = 0; frame < bass.Length; frame++)
        {
            long tick = Stopwatch.GetTimestamp();
            // A ring of pixel pack buffers lets GPU work continue while stdout is blocked.
            while (nextFrame < bass.Length && nextFrame - frame < readbacks.Length)
            {
                gl.Uniform1f(timeUniform, (float)((double)nextFrame / fps));
                gl.Uniform1f(bassUniform, bass[nextFrame]);
                if (customShader)
                {
                    if (frameUniform >= 0)
                        gl.Uniform1i(frameUniform, nextFrame);
                    // A fragment shader may discard pixels and leave the attachment unwritten.
                    Gl.glClear(0x00004000); // GL_COLOR_BUFFER_BIT
                }
                Gl.glDrawArrays(0x0005, 0, 4); // GL_TRIANGLE_STRIP
                gl.BindBuffer(PixelPackBuffer, readbacks[nextFrame % readbacks.Length]);
                // OpenGL's bottom row first matches the example's framebuffer read.
                Gl.glReadPixels(0, 0, width, height, Rgb, UnsignedByte, null);
                nextFrame++;
            }
            Gl.glFlush();
            CheckError("queuing pixel readback");
            gl.BindBuffer(PixelPackBuffer, readbacks[frame % readbacks.Length]);
            void* pixels = gl.MapBufferRange(PixelPackBuffer, 0, frameBytes, 0x0001); // GL_MAP_READ_BIT
            if (pixels == null)
                throw new InvalidOperationException("Could not map the OpenGL pixel buffer.");
            renderTicks += Stopwatch.GetTimestamp() - tick;

            byte unmapped;
            try
            {
                output.Write(new ReadOnlySpan<byte>(pixels, frameBytes));
            }
            finally
            {
                tick = Stopwatch.GetTimestamp();
                unmapped = gl.UnmapBuffer(PixelPackBuffer);
                renderTicks += Stopwatch.GetTimestamp() - tick;
            }
            if (unmapped == 0)
                throw new InvalidOperationException("The OpenGL pixel buffer became invalid.");
            if ((frame + 1) % fps == 0 || frame + 1 == bass.Length)
                Console.Error.WriteLine($"PROGRESS {frame + 1}/{bass.Length}");
        }
        output.Flush();
        double renderMs = renderTicks * 1000.0 / Stopwatch.Frequency;
        Console.Error.WriteLine(FormattableString.Invariant(
            $"BENCHMARK render_ms={renderMs:F3} total_ms={Stopwatch.GetElapsedTime(start).TotalMilliseconds:F3}"));
    }

    private uint LinkProgram(byte[]? fragmentSource)
    {
        uint vertex = CompileShader(0x8B31, ReadFixedShader("Vertex"), "fixed Vertex");
        uint fragment = CompileShader(0x8B30, fragmentSource ?? ReadFixedShader("Fragment"),
            customShader ? "custom fragment" : "fixed Fragment");
        uint program = gl.CreateProgram();
        gl.AttachShader(program, vertex);
        gl.AttachShader(program, fragment);
        gl.LinkProgram(program);
        gl.DeleteShader(vertex);
        gl.DeleteShader(fragment);
        int status;
        gl.GetProgramiv(program, 0x8B82, &status); // GL_LINK_STATUS
        if (status == 0)
        {
            byte* log = stackalloc byte[512];
            int length;
            gl.GetProgramInfoLog(program, 512, &length, log);
            string kind = customShader ? "custom" : "fixed";
            throw new InvalidOperationException($"Could not link the {kind} shader program. {ReadLog(log, length)}");
        }
        return program;
    }

    private static byte[] ReadFixedShader(string name)
    {
        using Stream sourceStream = typeof(Renderer).Assembly.GetManifestResourceStream($"GlVideo.{name}.glsl")
            ?? throw new InvalidOperationException($"The fixed {name} shader is missing.");
        byte[] source = new byte[checked((int)sourceStream.Length)];
        sourceStream.ReadExactly(source);
        return source;
    }

    private uint CompileShader(uint shaderType, byte[] source, string description)
    {
        int length = source.Length;
        uint shader = gl.CreateShader(shaderType);
        fixed (byte* bytes = source)
        {
            byte* pointer = bytes;
            gl.ShaderSource(shader, 1, &pointer, &length);
        }
        gl.CompileShader(shader);
        int status;
        gl.GetShaderiv(shader, 0x8B81, &status); // GL_COMPILE_STATUS
        if (status == 0)
        {
            byte* log = stackalloc byte[512];
            gl.GetShaderInfoLog(shader, 512, &length, log);
            throw new InvalidOperationException($"Could not compile the {description} shader. {ReadLog(log, length)}");
        }
        return shader;
    }

    private void CreateVertices(uint position)
    {
        uint vao, vertices;
        gl.GenVertexArrays(1, &vao);
        gl.BindVertexArray(vao);
        gl.GenBuffers(1, &vertices);
        gl.BindBuffer(ArrayBuffer, vertices);
        float* points = stackalloc float[] { -1, -1, 1, -1, -1, 1, 1, 1 };
        gl.BufferData(ArrayBuffer, 8 * sizeof(float), points, 0x88E4); // GL_STATIC_DRAW
        gl.EnableVertexAttribArray(position);
        gl.VertexAttribPointer(position, 2, 0x1406, 0, 2 * sizeof(float), null); // GL_FLOAT
    }

    private void CreateTarget()
    {
        uint target, color;
        gl.GenFramebuffers(1, &target);
        gl.BindFramebuffer(Framebuffer, target);
        gl.GenRenderbuffers(1, &color);
        gl.BindRenderbuffer(Renderbuffer, color);
        gl.RenderbufferStorage(Renderbuffer, 0x8051, width, height); // GL_RGB8
        gl.FramebufferRenderbuffer(Framebuffer, ColorAttachment0, Renderbuffer, color);
        uint status = gl.CheckFramebufferStatus(Framebuffer);
        if (status != 0x8CD5) // GL_FRAMEBUFFER_COMPLETE
            throw new InvalidOperationException($"The OpenGL framebuffer is incomplete (0x{status:X}).");
        Gl.glReadBuffer(ColorAttachment0);
        Gl.glViewport(0, 0, width, height);
    }

    private void UploadText(byte[] text)
    {
        uint texture;
        Gl.glGenTextures(1, &texture);
        Gl.glBindTexture(Texture2D, texture);
        Gl.glTexParameteri(Texture2D, 0x2801, 0x2601); // GL_TEXTURE_MIN_FILTER, GL_LINEAR
        Gl.glTexParameteri(Texture2D, 0x2800, 0x2601); // GL_TEXTURE_MAG_FILTER, GL_LINEAR
        fixed (byte* bytes = text)
            Gl.glTexImage2D(Texture2D, 0, 0x8058, width, height, 0, Rgba, UnsignedByte, bytes); // GL_RGBA8
    }

    private static int GetLocation(uint program, ReadOnlySpan<byte> name,
        delegate* unmanaged[Stdcall]<uint, byte*, int> find, bool required = true)
    {
        int location;
        fixed (byte* bytes = name)
            location = find(program, bytes);
        if (required && location < 0)
            throw new InvalidOperationException($"Missing shader input {Encoding.UTF8.GetString(name[..^1])}.");
        return location;
    }

    private static string ReadLog(byte* log, int length) =>
        Encoding.UTF8.GetString(new ReadOnlySpan<byte>(log, Math.Clamp(length, 0, 512)));

    private static void CheckError(string operation)
    {
        uint error = Gl.glGetError();
        if (error != 0)
            throw new InvalidOperationException($"OpenGL error 0x{error:X} while {operation}.");
    }
}
