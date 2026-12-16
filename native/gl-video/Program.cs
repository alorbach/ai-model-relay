using System.Buffers.Binary;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;

namespace GlVideo;

internal static class Program
{
    private const int MaxShaderBytes = 65_536;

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

            bool probe = args is ["--probe"];
            int width = 0, height = 0, fps = 0, frames = 0;
            if (!probe && (args.Length != 4
                || !TryReadInt(args[0], 3840, out width)
                || !TryReadInt(args[1], 2160, out height)
                || !TryReadInt(args[2], 60, out fps)
                || !TryReadInt(args[3], fps * 7200, out frames)))
            {
                throw new ArgumentException("Usage: GlVideo.exe [--isolated] (--probe | WIDTH HEIGHT FPS FRAMES)");
            }

            EnsureWindows();
            if (isolated)
                return Isolation.Launch(args);
            if (isolatedChild)
                Isolation.VerifyChild();
            else
                using (Process process = Process.GetCurrentProcess())
                    process.PriorityClass = ProcessPriorityClass.BelowNormal;

            // Validate custom source before creating a WGL context or calling the driver.
            (float[] Bass, byte[] Texture, byte[]? Shader)? customInput = isolatedChild && !probe
                ? ReadInput(width, height, frames, customShader: true)
                : null;

            using var context = new WglContext();
            Console.Error.WriteLine($"GPU_RENDERER {context.Renderer}");
            if (probe)
                return 0;

            var (bass, texture, shader) = customInput ?? ReadInput(width, height, frames, customShader: false);
            using Stream output = Console.OpenStandardOutput();
            new Renderer(width, height, texture, shader).Render(bass, fps, output);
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
        var bass = new float[frames];
        input.ReadExactly(MemoryMarshal.AsBytes(bass.AsSpan()));
        foreach (float sample in bass)
        {
            if (!float.IsFinite(sample) || sample < 0 || sample > 1)
                throw new InvalidDataException("Bass values must be finite float32 values from 0 to 1.");
        }

        byte[] texture = GC.AllocateUninitializedArray<byte>(width * height * 4);
        input.ReadExactly(texture);
        byte[]? shader = customShader ? ReadShader(input) : null;
        if (input.ReadByte() != -1)
            throw new InvalidDataException("Unexpected trailing renderer input.");
        return (bass, texture, shader);
    }

    private static byte[] ReadShader(Stream input)
    {
        Span<byte> size = stackalloc byte[sizeof(uint)];
        input.ReadExactly(size);
        uint length = BinaryPrimitives.ReadUInt32LittleEndian(size);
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
