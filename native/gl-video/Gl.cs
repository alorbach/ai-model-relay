using System.Runtime.InteropServices;

namespace GlVideo;

internal sealed unsafe class Gl
{
    internal readonly delegate* unmanaged[Stdcall]<uint, uint> CreateShader =
        (delegate* unmanaged[Stdcall]<uint, uint>)WglContext.Resolve("glCreateShader");
    internal readonly delegate* unmanaged[Stdcall]<uint, int, byte**, int*, void> ShaderSource =
        (delegate* unmanaged[Stdcall]<uint, int, byte**, int*, void>)WglContext.Resolve("glShaderSource");
    internal readonly delegate* unmanaged[Stdcall]<uint, void> CompileShader =
        (delegate* unmanaged[Stdcall]<uint, void>)WglContext.Resolve("glCompileShader");
    internal readonly delegate* unmanaged[Stdcall]<uint, uint, int*, void> GetShaderiv =
        (delegate* unmanaged[Stdcall]<uint, uint, int*, void>)WglContext.Resolve("glGetShaderiv");
    internal readonly delegate* unmanaged[Stdcall]<uint, int, int*, byte*, void> GetShaderInfoLog =
        (delegate* unmanaged[Stdcall]<uint, int, int*, byte*, void>)WglContext.Resolve("glGetShaderInfoLog");
    internal readonly delegate* unmanaged[Stdcall]<uint> CreateProgram =
        (delegate* unmanaged[Stdcall]<uint>)WglContext.Resolve("glCreateProgram");
    internal readonly delegate* unmanaged[Stdcall]<uint, uint, void> AttachShader =
        (delegate* unmanaged[Stdcall]<uint, uint, void>)WglContext.Resolve("glAttachShader");
    internal readonly delegate* unmanaged[Stdcall]<uint, void> DeleteShader =
        (delegate* unmanaged[Stdcall]<uint, void>)WglContext.Resolve("glDeleteShader");
    internal readonly delegate* unmanaged[Stdcall]<uint, void> LinkProgram =
        (delegate* unmanaged[Stdcall]<uint, void>)WglContext.Resolve("glLinkProgram");
    internal readonly delegate* unmanaged[Stdcall]<uint, uint, int*, void> GetProgramiv =
        (delegate* unmanaged[Stdcall]<uint, uint, int*, void>)WglContext.Resolve("glGetProgramiv");
    internal readonly delegate* unmanaged[Stdcall]<uint, int, int*, byte*, void> GetProgramInfoLog =
        (delegate* unmanaged[Stdcall]<uint, int, int*, byte*, void>)WglContext.Resolve("glGetProgramInfoLog");
    internal readonly delegate* unmanaged[Stdcall]<uint, void> UseProgram =
        (delegate* unmanaged[Stdcall]<uint, void>)WglContext.Resolve("glUseProgram");
    internal readonly delegate* unmanaged[Stdcall]<uint, byte*, int> GetAttribLocation =
        (delegate* unmanaged[Stdcall]<uint, byte*, int>)WglContext.Resolve("glGetAttribLocation");
    internal readonly delegate* unmanaged[Stdcall]<uint, byte*, int> GetUniformLocation =
        (delegate* unmanaged[Stdcall]<uint, byte*, int>)WglContext.Resolve("glGetUniformLocation");
    internal readonly delegate* unmanaged[Stdcall]<int, int, void> Uniform1i =
        (delegate* unmanaged[Stdcall]<int, int, void>)WglContext.Resolve("glUniform1i");
    internal readonly delegate* unmanaged[Stdcall]<int, float, void> Uniform1f =
        (delegate* unmanaged[Stdcall]<int, float, void>)WglContext.Resolve("glUniform1f");
    internal readonly delegate* unmanaged[Stdcall]<int, float, float, void> Uniform2f =
        (delegate* unmanaged[Stdcall]<int, float, float, void>)WglContext.Resolve("glUniform2f");
    internal readonly delegate* unmanaged[Stdcall]<int, uint*, void> GenVertexArrays =
        (delegate* unmanaged[Stdcall]<int, uint*, void>)WglContext.Resolve("glGenVertexArrays");
    internal readonly delegate* unmanaged[Stdcall]<uint, void> BindVertexArray =
        (delegate* unmanaged[Stdcall]<uint, void>)WglContext.Resolve("glBindVertexArray");
    internal readonly delegate* unmanaged[Stdcall]<int, uint*, void> GenBuffers =
        (delegate* unmanaged[Stdcall]<int, uint*, void>)WglContext.Resolve("glGenBuffers");
    internal readonly delegate* unmanaged[Stdcall]<uint, uint, void> BindBuffer =
        (delegate* unmanaged[Stdcall]<uint, uint, void>)WglContext.Resolve("glBindBuffer");
    internal readonly delegate* unmanaged[Stdcall]<uint, nint, void*, uint, void> BufferData =
        (delegate* unmanaged[Stdcall]<uint, nint, void*, uint, void>)WglContext.Resolve("glBufferData");
    internal readonly delegate* unmanaged[Stdcall]<uint, nint, nint, uint, void*> MapBufferRange =
        (delegate* unmanaged[Stdcall]<uint, nint, nint, uint, void*>)WglContext.Resolve("glMapBufferRange");
    internal readonly delegate* unmanaged[Stdcall]<uint, byte> UnmapBuffer =
        (delegate* unmanaged[Stdcall]<uint, byte>)WglContext.Resolve("glUnmapBuffer");
    internal readonly delegate* unmanaged[Stdcall]<uint, void> EnableVertexAttribArray =
        (delegate* unmanaged[Stdcall]<uint, void>)WglContext.Resolve("glEnableVertexAttribArray");
    internal readonly delegate* unmanaged[Stdcall]<uint, int, uint, byte, int, void*, void> VertexAttribPointer =
        (delegate* unmanaged[Stdcall]<uint, int, uint, byte, int, void*, void>)WglContext.Resolve("glVertexAttribPointer");
    internal readonly delegate* unmanaged[Stdcall]<int, uint*, void> GenFramebuffers =
        (delegate* unmanaged[Stdcall]<int, uint*, void>)WglContext.Resolve("glGenFramebuffers");
    internal readonly delegate* unmanaged[Stdcall]<uint, uint, void> BindFramebuffer =
        (delegate* unmanaged[Stdcall]<uint, uint, void>)WglContext.Resolve("glBindFramebuffer");
    internal readonly delegate* unmanaged[Stdcall]<int, uint*, void> GenRenderbuffers =
        (delegate* unmanaged[Stdcall]<int, uint*, void>)WglContext.Resolve("glGenRenderbuffers");
    internal readonly delegate* unmanaged[Stdcall]<uint, uint, void> BindRenderbuffer =
        (delegate* unmanaged[Stdcall]<uint, uint, void>)WglContext.Resolve("glBindRenderbuffer");
    internal readonly delegate* unmanaged[Stdcall]<uint, uint, int, int, void> RenderbufferStorage =
        (delegate* unmanaged[Stdcall]<uint, uint, int, int, void>)WglContext.Resolve("glRenderbufferStorage");
    internal readonly delegate* unmanaged[Stdcall]<uint, uint, uint, uint, void> FramebufferRenderbuffer =
        (delegate* unmanaged[Stdcall]<uint, uint, uint, uint, void>)WglContext.Resolve("glFramebufferRenderbuffer");
    internal readonly delegate* unmanaged[Stdcall]<uint, uint, uint, uint, int, void> FramebufferTexture2D =
        (delegate* unmanaged[Stdcall]<uint, uint, uint, uint, int, void>)WglContext.Resolve("glFramebufferTexture2D");
    internal readonly delegate* unmanaged[Stdcall]<uint, uint> CheckFramebufferStatus =
        (delegate* unmanaged[Stdcall]<uint, uint>)WglContext.Resolve("glCheckFramebufferStatus");
    internal readonly delegate* unmanaged[Stdcall]<uint, void> ActiveTexture =
        (delegate* unmanaged[Stdcall]<uint, void>)WglContext.Resolve("glActiveTexture");
    internal readonly delegate* unmanaged[Stdcall]<uint, void> GenerateMipmap =
        (delegate* unmanaged[Stdcall]<uint, void>)WglContext.Resolve("glGenerateMipmap");

    [DllImport("opengl32.dll", ExactSpelling = true)]
    internal static extern nint glGetString(uint name);
    [DllImport("opengl32.dll", ExactSpelling = true)]
    internal static extern void glGetIntegerv(uint name, out int value);
    [DllImport("opengl32.dll", ExactSpelling = true)]
    internal static extern uint glGetError();
    [DllImport("opengl32.dll", ExactSpelling = true)]
    internal static extern void glGenTextures(int count, uint* names);
    [DllImport("opengl32.dll", ExactSpelling = true)]
    internal static extern void glBindTexture(uint target, uint name);
    [DllImport("opengl32.dll", ExactSpelling = true)]
    internal static extern void glTexParameteri(uint target, uint name, int value);
    [DllImport("opengl32.dll", ExactSpelling = true)]
    internal static extern void glTexImage2D(uint target, int level, int internalFormat, int width, int height,
        int border, uint format, uint type, void* data);
    [DllImport("opengl32.dll", ExactSpelling = true)]
    internal static extern void glTexSubImage2D(uint target, int level, int x, int y, int width, int height,
        uint format, uint type, void* data);
    [DllImport("opengl32.dll", ExactSpelling = true)]
    internal static extern void glPixelStorei(uint parameter, int value);
    [DllImport("opengl32.dll", ExactSpelling = true)]
    internal static extern void glReadBuffer(uint buffer);
    [DllImport("opengl32.dll", ExactSpelling = true)]
    internal static extern void glViewport(int x, int y, int width, int height);
    [DllImport("opengl32.dll", ExactSpelling = true)]
    internal static extern void glClear(uint mask);
    [DllImport("opengl32.dll", ExactSpelling = true)]
    internal static extern void glDrawArrays(uint mode, int first, int count);
    [DllImport("opengl32.dll", ExactSpelling = true)]
    internal static extern void glReadPixels(int x, int y, int width, int height, uint format, uint type, void* data);
    [DllImport("opengl32.dll", ExactSpelling = true)]
    internal static extern void glFlush();
}
