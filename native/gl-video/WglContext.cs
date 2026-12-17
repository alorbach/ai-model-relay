using System.Diagnostics;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;

namespace GlVideo;

internal sealed unsafe class WglContext : IDisposable
{
    private const string WindowClassName = "Relay.Native.GlVideo";
    private nint instance;
    private nint window;
    private nint dc;
    private nint legacyContext;
    private nint coreContext;
    private bool registered;
    private bool disposed;

    internal WglContext()
    {
        if (!OperatingSystem.IsWindows())
            throw new PlatformNotSupportedException("The WGL renderer requires Windows.");

        try
        {
            Renderer = InitializeWithTemporaryAffinity();
        }
        catch
        {
            Dispose();
            throw;
        }
    }

    [SupportedOSPlatform("windows")]
    private string InitializeWithTemporaryAffinity()
    {
        using Process process = Process.GetCurrentProcess();
        nint originalAffinity = process.ProcessorAffinity;
        nint startupAffinity = unchecked(originalAffinity & -originalAffinity);
        bool restrictAffinity = startupAffinity != originalAffinity;

        // The NVIDIA WGL driver can fault on a background thread during startup with multiple processors available.
        if (restrictAffinity)
            process.ProcessorAffinity = startupAffinity;

        try
        {
            instance = GetModuleHandle(null);
            fixed (char* name = WindowClassName)
            {
                var windowClass = new WindowClass
                {
                    Style = 0x0020, // CS_OWNDC
                    WindowProc = &WindowProc,
                    Instance = instance,
                    ClassName = name,
                };
                if (RegisterClass(ref windowClass) == 0)
                    throw Win32Failure("RegisterClassW");
            }
            // WS_POPUP | WS_CLIPSIBLINGS | WS_CLIPCHILDREN, without WS_VISIBLE.
            window = CreateWindowEx(0, WindowClassName, "", 0x86000000, 0, 0, 1, 1, 0, 0, instance, 0);
            registered = true;
            if (window == 0)
                throw Win32Failure("CreateWindowExW");
            dc = GetDC(window);
            if (dc == 0)
                throw Win32Failure("GetDC");

            var pixel = new PixelFormatDescriptor
            {
                Size = (ushort)sizeof(PixelFormatDescriptor),
                Version = 1,
                Flags = 0x0025, // PFD_DRAW_TO_WINDOW | PFD_SUPPORT_OPENGL | PFD_DOUBLEBUFFER
                ColorBits = 32,
            };
            int format = ChoosePixelFormat(dc, ref pixel);
            if (format == 0)
                throw Win32Failure("ChoosePixelFormat");
            if (SetPixelFormat(dc, format, ref pixel) == 0)
                throw Win32Failure("SetPixelFormat");

            legacyContext = wglCreateContext(dc);
            if (legacyContext == 0)
                throw Win32Failure("wglCreateContext");
            if (wglMakeCurrent(dc, legacyContext) == 0)
                throw Win32Failure("wglMakeCurrent (temporary context)");

            var createCore = (delegate* unmanaged[Stdcall]<nint, nint, int*, nint>)Resolve("wglCreateContextAttribsARB");
            int* attributes = stackalloc int[] { 0x2091, 3, 0x2092, 3, 0x9126, 0x0001, 0 };
            coreContext = createCore(dc, 0, attributes);
            if (coreContext == 0)
                throw new InvalidOperationException("Could not create an OpenGL 3.3 core WGL context.");
            if (wglMakeCurrent(dc, coreContext) == 0)
                throw Win32Failure("wglMakeCurrent (core context)");

            Gl.glGetIntegerv(0x821B, out int major);
            Gl.glGetIntegerv(0x821C, out int minor);
            Gl.glGetIntegerv(0x9126, out int profile);
            if (major < 3 || (major == 3 && minor < 3) || (profile & 1) == 0)
                throw new InvalidOperationException("OpenGL 3.3 or later with a core profile is required.");

            string vendor = Marshal.PtrToStringAnsi(Gl.glGetString(0x1F00)) ?? "unknown";
            string renderer = Marshal.PtrToStringAnsi(Gl.glGetString(0x1F01)) ?? "unknown";
            // An NVIDIA ICD is required. Reject software and translation-layer renderers.
            if (!vendor.Equals("NVIDIA Corporation", StringComparison.OrdinalIgnoreCase)
                || !renderer.StartsWith("NVIDIA ", StringComparison.OrdinalIgnoreCase))
            {
                throw new InvalidOperationException($"NVIDIA OpenGL required, found {vendor} / {renderer}.");
            }
            return Program.OneLine(renderer);
        }
        catch
        {
            Dispose();
            throw;
        }
        finally
        {
            if (restrictAffinity)
                process.ProcessorAffinity = originalAffinity;
        }
    }

    internal string Renderer { get; }

    internal static nint Resolve(string name)
    {
        nint address = wglGetProcAddress(name);
        if (address is 0 or 1 or 2 or 3 or -1)
            throw new InvalidOperationException($"The current WGL driver does not provide {name}.");
        return address;
    }

    public void Dispose()
    {
        if (disposed)
            return;
        disposed = true;

        if (legacyContext != 0 || coreContext != 0)
            _ = wglMakeCurrent(0, 0);
        if (coreContext != 0)
            _ = wglDeleteContext(coreContext);
        if (legacyContext != 0)
            _ = wglDeleteContext(legacyContext);
        if (dc != 0)
            _ = ReleaseDC(window, dc);
        if (window != 0)
            _ = DestroyWindow(window);
        if (registered)
            _ = UnregisterClass(WindowClassName, instance);
    }

    private static InvalidOperationException Win32Failure(string operation) =>
        new($"{operation} failed with Win32 error {Marshal.GetLastPInvokeError()}.");

    [UnmanagedCallersOnly(CallConvs = [typeof(CallConvStdcall)])]
    private static nint WindowProc(nint window, uint message, nuint wParam, nint lParam) =>
        DefWindowProc(window, message, wParam, lParam);

    [StructLayout(LayoutKind.Sequential)]
    private struct WindowClass
    {
        internal uint Style;
        internal delegate* unmanaged[Stdcall]<nint, uint, nuint, nint, nint> WindowProc;
        internal int ClassExtra, WindowExtra;
        internal nint Instance, Icon, Cursor, Background;
        internal char* MenuName, ClassName;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PixelFormatDescriptor
    {
        internal ushort Size, Version;
        internal uint Flags;
        internal byte PixelType, ColorBits, RedBits, RedShift, GreenBits, GreenShift, BlueBits, BlueShift,
            AlphaBits, AlphaShift, AccumBits, AccumRedBits, AccumGreenBits, AccumBlueBits, AccumAlphaBits,
            DepthBits, StencilBits, AuxBuffers, LayerType, Reserved;
        internal uint LayerMask, VisibleMask, DamageMask;
    }

    [DllImport("kernel32.dll", EntryPoint = "GetModuleHandleW", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern nint GetModuleHandle(string? name);
    [DllImport("user32.dll", EntryPoint = "RegisterClassW", ExactSpelling = true, SetLastError = true)]
    private static extern ushort RegisterClass(ref WindowClass windowClass);
    [DllImport("user32.dll", EntryPoint = "UnregisterClassW", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int UnregisterClass(string className, nint instance);
    [DllImport("user32.dll", EntryPoint = "CreateWindowExW", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern nint CreateWindowEx(uint styleEx, string className, string title, uint style, int x, int y,
        int width, int height, nint parent, nint menu, nint instance, nint parameter);
    [DllImport("user32.dll", EntryPoint = "DefWindowProcW", ExactSpelling = true)]
    private static extern nint DefWindowProc(nint window, uint message, nuint wParam, nint lParam);
    [DllImport("user32.dll", SetLastError = true)]
    private static extern nint GetDC(nint window);
    [DllImport("user32.dll")]
    private static extern int ReleaseDC(nint window, nint dc);
    [DllImport("user32.dll")]
    private static extern int DestroyWindow(nint window);
    [DllImport("gdi32.dll", SetLastError = true)]
    private static extern int ChoosePixelFormat(nint dc, ref PixelFormatDescriptor pixel);
    [DllImport("gdi32.dll", SetLastError = true)]
    private static extern int SetPixelFormat(nint dc, int format, ref PixelFormatDescriptor pixel);
    [DllImport("opengl32.dll", ExactSpelling = true, SetLastError = true)]
    private static extern nint wglCreateContext(nint dc);
    [DllImport("opengl32.dll", ExactSpelling = true, SetLastError = true)]
    private static extern int wglMakeCurrent(nint dc, nint context);
    [DllImport("opengl32.dll", ExactSpelling = true)]
    private static extern int wglDeleteContext(nint context);
    [DllImport("opengl32.dll", CharSet = CharSet.Ansi, ExactSpelling = true)]
    private static extern nint wglGetProcAddress(string name);
}
