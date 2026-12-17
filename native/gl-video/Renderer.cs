using System.Diagnostics;
using System.Text;

namespace GlVideo;

[Flags]
internal enum TextureFlags : uint
{
    Srgb = 1,
    Nearest = 2,
    Repeat = 4,
    Mipmaps = 8,
}

internal readonly record struct TextureDescriptor(int Width, int Height, TextureFlags Flags)
{
    internal bool HasMipmaps => (Flags & TextureFlags.Mipmaps) != 0;

    internal long EstimateBytes()
    {
        int width = Width;
        int height = Height;
        long bytes = (long)width * height * 4;
        while (HasMipmaps && (width > 1 || height > 1))
        {
            width = Math.Max(1, width / 2);
            height = Math.Max(1, height / 2);
            bytes += (long)width * height * 4;
        }
        return bytes;
    }
}

internal sealed unsafe class Renderer
{
    internal const int MaxTextures = 8;
    internal const int DataValuesPerFrame = 16;
    private const int TextureUploadBufferBytes = 4 * 1024 * 1024;
    private const int SceneBytesPerPixel = 8; // GL_RGBA16F
    private const uint ArrayBuffer = 0x8892;
    private const uint PixelPackBuffer = 0x88EB;
    private const uint Framebuffer = 0x8D40;
    private const uint Renderbuffer = 0x8D41;
    private const uint ColorAttachment0 = 0x8CE0;
    private const uint Texture2D = 0x0DE1;
    private const uint Texture0 = 0x84C0;
    private const uint SceneTextureUnit = Texture0 + MaxTextures;
    private const uint UnsignedByte = 0x1401;
    private const uint Rgb = 0x1907;
    private const uint Rgba = 0x1908;

    private readonly Gl gl = new();
    private readonly int width;
    private readonly int height;
    private readonly int frameBytes;
    private readonly uint[] readbacks = new uint[3];

    private sealed record ShaderPass(uint Program, uint VertexArray, int TimeUniform, int BassUniform,
        int FrameUniform, (int Index, int Location)[] DataUniforms, bool Clear);

    internal Renderer(int width, int height)
    {
        this.width = width;
        this.height = height;
        frameBytes = width * height * 3;
    }

    private ShaderPass CreatePass(byte[]? fragmentSource, bool v2, bool postprocess = false)
    {
        bool customShader = fragmentSource is not null;
        string kind = postprocess ? "GLV2 postprocessing" : customShader ? "custom" : "fixed";
        uint program = LinkProgram(fragmentSource, kind);
        gl.UseProgram(program);
        int timeUniform = GetLocation(program, "u_time\0"u8, gl.GetUniformLocation, required: !customShader);
        int bassUniform = GetLocation(program, "u_bass\0"u8, gl.GetUniformLocation, required: !customShader);
        int frameUniform = -1;
        (int Index, int Location)[] dataUniforms = [];
        gl.Uniform1i(GetLocation(program, "u_text\0"u8, gl.GetUniformLocation, required: !customShader), 0);
        if (v2)
        {
            Span<byte> name = stackalloc byte[7];
            "u_tex0\0"u8.CopyTo(name);
            for (int unit = 0; unit < MaxTextures; unit++)
            {
                name[5] = (byte)('0' + unit);
                gl.Uniform1i(GetLocation(program, name, gl.GetUniformLocation, required: false), unit);
            }
            var locations = new List<(int Index, int Location)>(DataValuesPerFrame);
            for (int index = 0; index < DataValuesPerFrame; index++)
            {
                byte[] element = Encoding.ASCII.GetBytes(FormattableString.Invariant($"u_data[{index}]\0"));
                int location = GetLocation(program, element, gl.GetUniformLocation, required: false);
                if (location >= 0)
                    locations.Add((index, location));
            }
            dataUniforms = locations.ToArray();
        }
        if (customShader)
        {
            frameUniform = GetLocation(program, "u_frame\0"u8, gl.GetUniformLocation, required: false);
            gl.Uniform2f(GetLocation(program, "u_resolution\0"u8, gl.GetUniformLocation, required: false), width, height);
        }
        if (postprocess)
            gl.Uniform1i(GetLocation(program, "u_scene_tex\0"u8, gl.GetUniformLocation, required: false), MaxTextures);

        uint vertexArray = CreateVertices((uint)GetLocation(program, "in_pos\0"u8, gl.GetAttribLocation));
        CheckError($"setting up the {kind} shader program");
        return new ShaderPass(program, vertexArray, timeUniform, bassUniform, frameUniform, dataUniforms, customShader);
    }

    private void CreateReadbacks()
    {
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

    internal void Render(float[] bass, float[]? data, int fps, byte[]? fragmentSource, Stream output,
        byte[]? postSource = null)
    {
        ShaderPass scene = CreatePass(fragmentSource, v2: data is not null);
        ShaderPass? post = null;
        uint sceneTarget = 0, sceneTexture = 0;
        if (postSource is not null)
        {
            EnsureSceneCapacity();
            post = CreatePass(postSource, v2: true, postprocess: true);
            (sceneTarget, sceneTexture) = CreateSceneTarget();
        }
        uint target = CreateTarget();
        CreateReadbacks();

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
                float time = (float)((double)nextFrame / fps);
                if (post is null)
                {
                    DrawFrame(scene, nextFrame, time, bass[nextFrame], data);
                }
                else
                {
                    // The scene texture is bound for sampling only while the output framebuffer is active.
                    gl.ActiveTexture(SceneTextureUnit);
                    Gl.glBindTexture(Texture2D, 0);
                    gl.BindFramebuffer(Framebuffer, sceneTarget);
                    gl.UseProgram(scene.Program);
                    gl.BindVertexArray(scene.VertexArray);
                    DrawFrame(scene, nextFrame, time, bass[nextFrame], data);

                    gl.BindFramebuffer(Framebuffer, target);
                    Gl.glBindTexture(Texture2D, sceneTexture);
                    gl.UseProgram(post.Program);
                    gl.BindVertexArray(post.VertexArray);
                    DrawFrame(post, nextFrame, time, bass[nextFrame], data);
                }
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

    private void DrawFrame(ShaderPass pass, int frame, float time, float bass, float[]? data)
    {
        gl.Uniform1f(pass.TimeUniform, time);
        gl.Uniform1f(pass.BassUniform, bass);
        if (data is not null)
        {
            int offset = frame * DataValuesPerFrame;
            foreach (var (index, location) in pass.DataUniforms)
                gl.Uniform1f(location, data[offset + index]);
        }
        if (pass.FrameUniform >= 0)
            gl.Uniform1i(pass.FrameUniform, frame);
        // A fragment shader may discard pixels and leave the attachment unwritten.
        if (pass.Clear)
            Gl.glClear(0x00004000); // GL_COLOR_BUFFER_BIT
        Gl.glDrawArrays(0x0005, 0, 4); // GL_TRIANGLE_STRIP
    }

    private uint LinkProgram(byte[]? fragmentSource, string kind)
    {
        uint vertex = CompileShader(0x8B31, ReadFixedShader("Vertex"), "fixed Vertex");
        string fragmentDescription = fragmentSource is null ? "fixed Fragment" : $"{kind} fragment";
        uint fragment = CompileShader(0x8B30, fragmentSource ?? ReadFixedShader("Fragment"), fragmentDescription);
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

    private uint CreateVertices(uint position)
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
        return vao;
    }

    private uint CreateTarget()
    {
        uint target, color;
        gl.GenFramebuffers(1, &target);
        gl.BindFramebuffer(Framebuffer, target);
        gl.GenRenderbuffers(1, &color);
        gl.BindRenderbuffer(Renderbuffer, color);
        gl.RenderbufferStorage(Renderbuffer, 0x8051, width, height); // GL_RGB8
        CheckError("allocating the framebuffer");
        gl.FramebufferRenderbuffer(Framebuffer, ColorAttachment0, Renderbuffer, color);
        VerifyFramebuffer("framebuffer");
        Gl.glReadBuffer(ColorAttachment0);
        Gl.glViewport(0, 0, width, height);
        return target;
    }

    private (uint Target, uint Texture) CreateSceneTarget()
    {
        uint target, texture;
        gl.GenFramebuffers(1, &target);
        gl.BindFramebuffer(Framebuffer, target);
        gl.ActiveTexture(SceneTextureUnit);
        Gl.glGenTextures(1, &texture);
        Gl.glBindTexture(Texture2D, texture);
        Gl.glTexParameteri(Texture2D, 0x2801, 0x2601); // GL_TEXTURE_MIN_FILTER, GL_LINEAR
        Gl.glTexParameteri(Texture2D, 0x2800, 0x2601); // GL_TEXTURE_MAG_FILTER, GL_LINEAR
        Gl.glTexParameteri(Texture2D, 0x2802, 0x812F); // GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE
        Gl.glTexParameteri(Texture2D, 0x2803, 0x812F); // GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE
        Gl.glTexImage2D(Texture2D, 0, 0x881A, width, height, 0, Rgba, 0x140B, null); // GL_RGBA16F, GL_HALF_FLOAT
        CheckError("allocating the GLV2 scene texture");
        gl.FramebufferTexture2D(Framebuffer, ColorAttachment0, Texture2D, texture, 0);
        VerifyFramebuffer("GLV2 scene framebuffer");
        Gl.glBindTexture(Texture2D, 0);
        return (target, texture);
    }

    private void VerifyFramebuffer(string description)
    {
        uint status = gl.CheckFramebufferStatus(Framebuffer);
        if (status != 0x8CD5) // GL_FRAMEBUFFER_COMPLETE
            throw new InvalidOperationException($"The OpenGL {description} is incomplete (0x{status:X}).");
    }

    internal void UploadLegacyTexture(byte[] text)
    {
        uint texture;
        Gl.glGenTextures(1, &texture);
        Gl.glBindTexture(Texture2D, texture);
        Gl.glTexParameteri(Texture2D, 0x2801, 0x2601); // GL_TEXTURE_MIN_FILTER, GL_LINEAR
        Gl.glTexParameteri(Texture2D, 0x2800, 0x2601); // GL_TEXTURE_MAG_FILTER, GL_LINEAR
        fixed (byte* bytes = text)
            Gl.glTexImage2D(Texture2D, 0, 0x8058, width, height, 0, Rgba, UnsignedByte, bytes); // GL_RGBA8
        CheckError("uploading the texture");
    }

    internal void UploadTextures(Stream input, TextureDescriptor[] textures)
    {
        EnsureTextureCapacity(textures);
        int bufferBytes = Math.Min(TextureUploadBufferBytes,
            textures.Max(texture => texture.Width * texture.Height * 4));
        var buffer = GC.AllocateUninitializedArray<byte>(bufferBytes);
        for (int index = 0; index < textures.Length; index++)
            UploadTexture(input, textures[index], index, buffer);
        gl.ActiveTexture(Texture0);
    }

    private void EnsureTextureCapacity(TextureDescriptor[] textures)
    {
        Gl.glGetIntegerv(0x0D33, out int maxTextureSize); // GL_MAX_TEXTURE_SIZE
        for (int index = 0; index < textures.Length; index++)
        {
            TextureDescriptor texture = textures[index];
            if (texture.Width > maxTextureSize || texture.Height > maxTextureSize)
                throw new InvalidOperationException($"Texture {index} exceeds the GPU's {maxTextureSize}-pixel texture limit.");
        }

        EnsureVramCapacity(textures.Sum(texture => texture.EstimateBytes()) + OutputVramBytes());
    }

    private void EnsureSceneCapacity()
    {
        Gl.glGetIntegerv(0x0D33, out int maxTextureSize); // GL_MAX_TEXTURE_SIZE
        if (width > maxTextureSize || height > maxTextureSize)
            throw new InvalidOperationException($"The GLV2 scene texture exceeds the GPU's {maxTextureSize}-pixel texture limit.");

        // The uploaded textures already count against the driver's available VRAM.
        EnsureVramCapacity(OutputVramBytes() + (long)width * height * SceneBytesPerPixel);
    }

    // Budget four bytes per framebuffer pixel plus the three RGB readback buffers.
    private long OutputVramBytes() => (long)width * height * 4 + (long)frameBytes * readbacks.Length;

    private static void EnsureVramCapacity(long requiredBytes)
    {
        Gl.glGetIntegerv(0x9049, out int availableKiB); // GL_GPU_MEMORY_INFO_CURRENT_AVAILABLE_VIDMEM_NVX
        if (Gl.glGetError() != 0 || availableKiB < 0)
            throw new InvalidOperationException("The NVIDIA driver could not report available GPU VRAM.");

        if (requiredBytes > (long)availableKiB * 1024)
        {
            long requiredMiB = (requiredBytes + 1_048_575) / 1_048_576;
            throw new InvalidOperationException(
                $"Insufficient GPU VRAM for GLV2 rendering. Need at least {requiredMiB} MiB, available {availableKiB / 1024} MiB.");
        }
    }

    private void UploadTexture(Stream input, TextureDescriptor descriptor, int index, byte[] buffer)
    {
        gl.ActiveTexture(Texture0 + (uint)index);
        uint texture;
        Gl.glGenTextures(1, &texture);
        Gl.glBindTexture(Texture2D, texture);

        bool nearest = (descriptor.Flags & TextureFlags.Nearest) != 0;
        int magFilter = nearest ? 0x2600 : 0x2601; // GL_NEAREST or GL_LINEAR
        int minFilter = descriptor.HasMipmaps ? (nearest ? 0x2700 : 0x2703) : magFilter;
        int wrap = (descriptor.Flags & TextureFlags.Repeat) != 0 ? 0x2901 : 0x812F; // GL_REPEAT or GL_CLAMP_TO_EDGE
        int format = (descriptor.Flags & TextureFlags.Srgb) != 0 ? 0x8C43 : 0x8058; // GL_SRGB8_ALPHA8 or GL_RGBA8
        Gl.glTexParameteri(Texture2D, 0x2801, minFilter); // GL_TEXTURE_MIN_FILTER
        Gl.glTexParameteri(Texture2D, 0x2800, magFilter); // GL_TEXTURE_MAG_FILTER
        Gl.glTexParameteri(Texture2D, 0x2802, wrap); // GL_TEXTURE_WRAP_S
        Gl.glTexParameteri(Texture2D, 0x2803, wrap); // GL_TEXTURE_WRAP_T
        Gl.glTexImage2D(Texture2D, 0, format, descriptor.Width, descriptor.Height, 0, Rgba, UnsignedByte, null);
        CheckError($"allocating texture {index}");

        int rowBytes = descriptor.Width * 4;
        int rowsPerChunk = buffer.Length / rowBytes;
        for (int y = 0; y < descriptor.Height; y += rowsPerChunk)
        {
            int rows = Math.Min(rowsPerChunk, descriptor.Height - y);
            input.ReadExactly(buffer.AsSpan(0, rows * rowBytes));
            fixed (byte* bytes = buffer)
                Gl.glTexSubImage2D(Texture2D, 0, 0, y, descriptor.Width, rows, Rgba, UnsignedByte, bytes);
        }
        if (descriptor.HasMipmaps)
            gl.GenerateMipmap(Texture2D);
        CheckError($"uploading texture {index}");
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
        if (error == 0x0505) // GL_OUT_OF_MEMORY
            throw new InvalidOperationException($"OpenGL ran out of GPU memory while {operation}.");
        if (error != 0)
            throw new InvalidOperationException($"OpenGL error 0x{error:X} while {operation}.");
    }
}
