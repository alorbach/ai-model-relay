using System.Buffers.Binary;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;

namespace GlVideo;

internal static class Program
{
    private const int MaxShaderBytes = 128 * 1024;

    private static int Main(string[] args)
    {
        try
        {
            if (args is ["--cleanup-profile", var profileId])
            {
                EnsureWindows();
                return Isolation.Cleanup(profileId);
            }

            bool isolated = args is ["--isolated", ..];
            bool isolatedChild = args is ["--isolated-child", ..];
            if (isolated || isolatedChild)
                args = args[1..];

            bool v2 = args is ["--v2", ..];
            if (v2)
                args = args[1..];

            bool probe = !v2 && args is ["--probe"];
            int width = 0, height = 0, fps = 0, frames = 0;
            if (!probe && (args.Length != 4
                || !TryReadInt(args[0], 3840, out width)
                || !TryReadInt(args[1], 2160, out height)
                || !TryReadInt(args[2], 60, out fps)
                || !TryReadInt(args[3], fps * 7200, out frames)))
            {
                throw new ArgumentException("Usage: GlVideo.exe [--isolated] (--probe | [--v2] WIDTH HEIGHT FPS FRAMES)");
            }

            EnsureWindows();
            if (isolated)
                return Isolation.Launch(args, v2);
            if (isolatedChild)
                Isolation.VerifyChild();
            else
                using (Process process = Process.GetCurrentProcess())
                    process.PriorityClass = ProcessPriorityClass.BelowNormal;

            if (v2)
                return RenderV2(width, height, fps, frames, isolatedChild);

            // Legacy input fits in memory, so validate its shader before creating a WGL context.
            (float[] Bass, byte[] Texture, byte[]? Shader)? customInput = isolatedChild && !probe
                ? ReadInput(width, height, frames, customShader: true)
                : null;

            using var context = new WglContext();
            Console.Error.WriteLine($"GPU_RENDERER {context.Renderer}");
            if (probe)
                return 0;

            var (bass, texture, shader) = customInput ?? ReadInput(width, height, frames, customShader: false);
            using Stream output = Console.OpenStandardOutput();
            var renderer = new Renderer(width, height);
            renderer.UploadLegacyTexture(texture);
            renderer.Render(bass, null, fps, shader, output);
            return 0;
        }
        catch (Exception error)
        {
            Console.Error.WriteLine($"ERROR {OneLine(error.Message)}");
            return 1;
        }
    }

    private static void EnsureWindows()
    {
        if (!OperatingSystem.IsWindows())
            throw new PlatformNotSupportedException("The WGL renderer requires Windows.");
    }

    private static (float[] Bass, byte[] Texture, byte[]? Shader) ReadInput(
        int width, int height, int frames, bool customShader)
    {
        using Stream input = Console.OpenStandardInput();
        float[] bass = ReadBass(input, frames);
        byte[] texture = GC.AllocateUninitializedArray<byte>(width * height * 4);
        input.ReadExactly(texture);
        byte[]? shader = customShader ? ReadShader(input) : null;
        VerifyEndOfInput(input);
        return (bass, texture, shader);
    }

    private static int RenderV2(int width, int height, int fps, int frames, bool customShader)
    {
        using Stream input = Console.OpenStandardInput();
        TextureDescriptor[] textures = ReadTextureDescriptors(input);
        float[] bass = ReadBass(input, frames);
        float[] data = ReadFloats(input, checked(frames * Renderer.DataValuesPerFrame));
        foreach (float value in data)
        {
            if (!float.IsFinite(value))
                throw new InvalidDataException("u_data values must be finite float32 values.");
        }

        using var context = new WglContext();
        Console.Error.WriteLine($"GPU_RENDERER {context.Renderer}");
        var renderer = new Renderer(width, height);
        renderer.UploadTextures(input, textures);
        byte[]? shader = customShader ? ReadShader(input) : null;
        byte[]? postShader = customShader ? ReadOptionalPostShader(input) : null;
        VerifyEndOfInput(input);

        using Stream output = Console.OpenStandardOutput();
        renderer.Render(bass, data, fps, shader, output, postShader);
        return 0;
    }

    private static TextureDescriptor[] ReadTextureDescriptors(Stream input)
    {
        Span<byte> header = stackalloc byte[12];
        input.ReadExactly(header);
        if (!header[..4].SequenceEqual("GLV2"u8))
            throw new InvalidDataException("Expected GLV2 renderer input.");

        uint sampleRate = BinaryPrimitives.ReadUInt32LittleEndian(header[4..]);
        if (sampleRate is not (44_100 or 48_000))
            throw new InvalidDataException("The GLV2 PCM sample rate must be 44100 or 48000 Hz.");

        uint count = BinaryPrimitives.ReadUInt32LittleEndian(header[8..]);
        if (count is < 1 or > Renderer.MaxTextures)
            throw new InvalidDataException($"GLV2 requires between 1 and {Renderer.MaxTextures} textures.");

        var textures = new TextureDescriptor[count];
        const TextureFlags allowedFlags = TextureFlags.Srgb | TextureFlags.Nearest |
            TextureFlags.Repeat | TextureFlags.Mipmaps;
        for (int index = 0; index < textures.Length; index++)
        {
            input.ReadExactly(header);
            uint width = BinaryPrimitives.ReadUInt32LittleEndian(header);
            uint height = BinaryPrimitives.ReadUInt32LittleEndian(header[4..]);
            var flags = (TextureFlags)BinaryPrimitives.ReadUInt32LittleEndian(header[8..]);
            if (width is < 1 or > 8192 || height is < 1 or > 8192)
                throw new InvalidDataException($"GLV2 texture {index} dimensions must be between 1 and 8192.");
            if ((flags & ~allowedFlags) != 0)
                throw new InvalidDataException($"GLV2 texture {index} contains unknown flags (0x{(uint)flags:X}).");
            textures[index] = new TextureDescriptor((int)width, (int)height, flags);
        }
        return textures;
    }

    private static float[] ReadBass(Stream input, int frames)
    {
        float[] bass = ReadFloats(input, frames);
        foreach (float sample in bass)
        {
            if (!float.IsFinite(sample) || sample < 0 || sample > 1)
                throw new InvalidDataException("Bass values must be finite float32 values from 0 to 1.");
        }

        return bass;
    }

    private static float[] ReadFloats(Stream input, int count)
    {
        float[] values = GC.AllocateUninitializedArray<float>(count);
        Span<byte> bytes = MemoryMarshal.AsBytes(values.AsSpan());
        input.ReadExactly(bytes);
        if (!BitConverter.IsLittleEndian)
        {
            Span<int> words = MemoryMarshal.Cast<byte, int>(bytes);
            BinaryPrimitives.ReverseEndianness(words, words);
        }
        return values;
    }

    private static void VerifyEndOfInput(Stream input)
    {
        if (input.ReadByte() != -1)
            throw new InvalidDataException("Unexpected trailing renderer input.");
    }

    private static byte[] ReadShader(Stream input)
    {
        Span<byte> size = stackalloc byte[sizeof(uint)];
        input.ReadExactly(size);
        return ReadShader(input, BinaryPrimitives.ReadUInt32LittleEndian(size));
    }

    private static byte[]? ReadOptionalPostShader(Stream input)
    {
        Span<byte> size = stackalloc byte[sizeof(uint)];
        int read = input.Read(size);
        if (read == 0)
            return null;

        try
        {
            input.ReadExactly(size[read..]);
            return ReadShader(input, BinaryPrimitives.ReadUInt32LittleEndian(size));
        }
        catch (EndOfStreamException error)
        {
            throw new InvalidDataException("The GLV2 post shader input is truncated.", error);
        }
        catch (InvalidDataException error)
        {
            throw new InvalidDataException($"Invalid GLV2 post shader. {error.Message}", error);
        }
    }

    private static byte[] ReadShader(Stream input, uint length)
    {
        if (length is 0 or > MaxShaderBytes)
            throw new InvalidDataException($"The custom GLSL must be between 1 and {MaxShaderBytes} bytes.");

        byte[] source = GC.AllocateUninitializedArray<byte>((int)length);
        input.ReadExactly(source);
        foreach (byte value in source)
        {
            if (value == '\\' || (value is < 32 or > 126 && value is not (9 or 10 or 13)))
                throw new InvalidDataException("The custom GLSL must be printable ASCII without backslashes.");
        }

        // Validate and compile the same bytes. Preserve newlines for compiler diagnostics.
        char[] shader = Encoding.ASCII.GetString(source).Replace("\r\n", "\n").Replace('\r', '\n').ToCharArray();
        RemoveShaderComments(shader);
        ValidateShaderDirectives(shader);
        return Encoding.ASCII.GetBytes(shader);
    }

    private static void RemoveShaderComments(Span<char> source)
    {
        for (int i = 0; i + 1 < source.Length; i++)
        {
            if (source[i] != '/' || source[i + 1] is not ('*' or '/'))
                continue;

            bool block = source[i + 1] == '*';
            source[i++] = ' ';
            source[i++] = ' ';
            if (block)
            {
                while (i + 1 < source.Length && (source[i] != '*' || source[i + 1] != '/'))
                {
                    if (source[i] != '\n')
                        source[i] = ' ';
                    i++;
                }
                if (i + 1 >= source.Length)
                    throw new InvalidDataException("The custom GLSL contains an unterminated block comment.");
                source[i] = ' ';
                source[i + 1] = ' ';
                i++;
            }
            else
            {
                while (i < source.Length && source[i] != '\n')
                    source[i++] = ' ';
            }
        }
    }

    private static void ValidateShaderDirectives(ReadOnlySpan<char> source)
    {
        bool seenVersion = false;
        foreach (Range range in source.Split('\n'))
        {
            ReadOnlySpan<char> line = source[range].Trim();
            if (line.IsEmpty)
                continue;

            if (line.Contains("%:", StringComparison.Ordinal) || line.Contains("??", StringComparison.Ordinal))
                throw new InvalidDataException("The custom GLSL contains unsupported preprocessor tokens.");

            if (line[0] != '#')
            {
                if (!seenVersion)
                    throw new InvalidDataException("The custom GLSL must start with #version 330 core.");
                if (line.Contains('#'))
                    throw new InvalidDataException("The custom GLSL contains an unexpected # token.");
                continue;
            }

            var directive = line[1..].TrimStart();
            int nameLength = 0;
            while (nameLength < directive.Length && (char.IsAsciiLetterOrDigit(directive[nameLength]) || directive[nameLength] == '_'))
                nameLength++;
            var name = directive[..nameLength];
            var arguments = directive[nameLength..].Trim();
            if (arguments.Contains('#'))
                throw new InvalidDataException("The custom GLSL contains an unexpected # token.");

            if (!seenVersion)
            {
                if (name is not "version" || !arguments.StartsWith("330", StringComparison.Ordinal)
                    || arguments.Length < 4 || arguments[3] is not (' ' or '\t') || arguments[4..].TrimStart() is not "core")
                {
                    throw new InvalidDataException("The custom GLSL must start with #version 330 core.");
                }
                seenVersion = true;
            }
            else if (name is not ("define" or "undef" or "if" or "ifdef" or "ifndef"
                or "elif" or "else" or "endif" or "line" or "error"))
            {
                throw new InvalidDataException("The custom GLSL contains an unsupported preprocessor directive.");
            }
        }
        if (!seenVersion)
            throw new InvalidDataException("The custom GLSL must start with #version 330 core.");
    }

    private static bool TryReadInt(string argument, int maximum, out int value) =>
        int.TryParse(argument, NumberStyles.None, CultureInfo.InvariantCulture, out value)
        && value >= 1 && value <= maximum;

    internal static string OneLine(string value) =>
        new(value.Take(512).Select(c => char.IsControl(c) ? ' ' : c).ToArray());
}
