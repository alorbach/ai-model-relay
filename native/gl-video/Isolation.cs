using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

namespace GlVideo;

internal static unsafe class Isolation
{
    private const string ProfileIdVariable = "GL_VIDEO_PROFILE_ID";
    private const string ProfilePrefix = "ai.model.relay.glvideo.";
    private const uint FileTypePipe = 3;
    private const uint FileReadData = 0x0001;
    private const uint FileWriteData = 0x0002;
    private const uint Synchronize = 0x00100000;
    private const uint CreateSuspended = 0x00000004;
    private const uint BelowNormalPriorityClass = 0x00004000;
    private const uint CreateUnicodeEnvironment = 0x00000400;
    private const uint ExtendedStartupInfoPresent = 0x00080000;
    private const uint CreateNoWindow = 0x08000000;
    private const uint StartfUseStdHandles = 0x00000100;
    private const uint Infinite = 0xffffffff;
    private const uint WaitObject0 = 0;
    private const int ErrorInsufficientBuffer = 122;
    private const uint TokenQuery = 0x0008;
    private const int TokenIsAppContainer = 29;
    private const int TokenCapabilities = 30;
    private const int JobObjectExtendedLimitInformation = 9;
    private const uint JobLimitActiveProcess = 0x0008;
    private const uint JobLimitProcessMemory = 0x0100;
    private const uint JobLimitJobMemory = 0x0200;
    private const uint JobLimitBreakaway = 0x0800;
    private const uint JobLimitSilentBreakaway = 0x1000;
    private const uint JobLimitKillOnClose = 0x2000;
    private const uint JobLimitFlags = JobLimitActiveProcess | JobLimitProcessMemory |
        JobLimitJobMemory | JobLimitKillOnClose;
    private const nuint MemoryLimit = 1024 * 1024 * 1024;
    private const nuint ProcThreadAttributeHandleList = 0x00020002;
    private const nuint ProcThreadAttributeSecurityCapabilities = 0x00020009;
    private const nuint ProcThreadAttributeJobList = 0x0002000d;

    internal static int Launch(string[] args, bool v2)
    {
        if (args is not ["--probe"] && (args.Length != 4 || args.Any(argument =>
            argument.Length is 0 or > 6 || argument.Any(character => !char.IsAsciiDigit(character)))))
        {
            throw new ArgumentException("Expected --probe or WIDTH HEIGHT FPS FRAMES.");
        }

        string profile = ProfileName(Environment.GetEnvironmentVariable(ProfileIdVariable));
        string executable = Environment.ProcessPath ?? throw new InvalidOperationException("Renderer path unavailable.");
        if (!string.Equals(Path.GetFileName(executable), "GlVideo.exe", StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("Isolation requires the GlVideo.exe application host.");

        // Only the three pipe endpoints are inheritable, with one-way I/O rights.
        using var input = DuplicatePipe(-10, FileReadData);
        using var output = DuplicatePipe(-11, FileWriteData);
        using var error = DuplicatePipe(-12, FileWriteData);

        CheckHResult(CreateAppContainerProfile(profile, profile, "Relay WGL renderer", 0, 0, out nint sid),
            "CreateAppContainerProfile");
        try
        {
            return LaunchInContainer(executable, args, v2, sid, input, output, error);
        }
        finally
        {
            _ = FreeSid(sid);
            DeleteProfile(profile);
        }
    }

    internal static int Cleanup(string uuid)
    {
        DeleteProfile(ProfileName(uuid));
        return 0;
    }

    internal static void VerifyChild()
    {
        if (!OpenProcessToken(GetCurrentProcess(), TokenQuery, out SafeFileHandle token))
            throw Win32Failure("OpenProcessToken");
        using (token)
        {
            uint isContainer;
            if (!GetTokenInformation(token, TokenIsAppContainer, &isContainer, sizeof(uint), out _))
                throw Win32Failure("GetTokenInformation(TokenIsAppContainer)");
            if (isContainer != 1)
                throw new InvalidOperationException("The renderer requires an AppContainer token.");

            // This fixed buffer accepts an empty TOKEN_GROUPS and rejects extra capabilities.
            uint* groups = stackalloc uint[16];
            bool read = GetTokenInformation(token, TokenCapabilities, groups, 16 * sizeof(uint), out uint size);
            if (!read && Marshal.GetLastPInvokeError() != ErrorInsufficientBuffer)
                throw Win32Failure("GetTokenInformation(TokenCapabilities)");
            if (!read || size < sizeof(uint) || groups[0] != 0)
                throw new InvalidOperationException("The renderer requires an AppContainer without capabilities.");
        }

        // A null handle queries the process's immediate job, including when nested in a host job.
        if (!QueryInformationJobObject(0, JobObjectExtendedLimitInformation, out JobLimits limits,
            (uint)sizeof(JobLimits), 0))
        {
            throw Win32Failure("QueryInformationJobObject");
        }
        const uint prohibitedFlags = JobLimitBreakaway | JobLimitSilentBreakaway;
        if ((limits.Basic.LimitFlags & (JobLimitFlags | prohibitedFlags)) != JobLimitFlags ||
            limits.Basic.ActiveProcessLimit != 1 || limits.ProcessMemoryLimit != MemoryLimit ||
            limits.JobMemoryLimit != MemoryLimit)
        {
            throw new InvalidOperationException("The renderer requires a job with one process and bounded memory.");
        }
    }

    private static string ProfileName(string? uuid)
    {
        if (uuid?.Length != 36 || !Guid.TryParseExact(uuid, "D", out Guid id) || id == Guid.Empty)
            throw new ArgumentException($"A canonical {ProfileIdVariable} UUID is required.");
        return ProfilePrefix + id.ToString("N");
    }

    private static void DeleteProfile(string profile)
    {
        if (DeleteAppContainerProfile(profile) < 0)
            CheckHResult(DeleteAppContainerProfile(profile), "DeleteAppContainerProfile");
    }

    private static SafeFileHandle DuplicatePipe(int standardHandle, uint access)
    {
        nint source = GetStdHandle(standardHandle);
        if (source is 0 or -1 || GetFileType(source) != FileTypePipe)
            throw new InvalidOperationException("Isolated rendering requires redirected standard pipes.");
        nint process = GetCurrentProcess();
        if (!DuplicateHandle(process, source, process, out SafeFileHandle duplicate, access | Synchronize, true, 0))
            throw Win32Failure("DuplicateHandle");
        return duplicate;
    }

    private static int LaunchInContainer(string executable, string[] args, bool v2, nint sid, SafeFileHandle input,
        SafeFileHandle output, SafeFileHandle error)
    {
        using SafeFileHandle job = CreateJobObject(0, null);
        if (job.IsInvalid)
            throw Win32Failure("CreateJobObjectW");
        var limits = new JobLimits
        {
            Basic = new BasicJobLimits { LimitFlags = JobLimitFlags, ActiveProcessLimit = 1 },
            ProcessMemoryLimit = MemoryLimit,
            JobMemoryLimit = MemoryLimit,
        };
        if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, in limits, (uint)sizeof(JobLimits)))
            throw Win32Failure("SetInformationJobObject");

        string environment = BuildEnvironment(sid);
        string version = v2 ? "--v2 " : "";
        char[] commandLine = $"\"{executable}\" --isolated-child {version}{string.Join(' ', args)}\0".ToCharArray();
        string directory = Path.GetDirectoryName(executable) ?? throw new InvalidOperationException("Renderer directory unavailable.");

        var capabilities = new SecurityCapabilities { AppContainerSid = sid };
        nint* stdio = stackalloc nint[] { input.DangerousGetHandle(), output.DangerousGetHandle(), error.DangerousGetHandle() };
        nint jobHandle = job.DangerousGetHandle();
        nuint attributesSize = 0;
        _ = InitializeProcThreadAttributeList(0, 3, 0, ref attributesSize);
        if (attributesSize == 0)
            throw Win32Failure("InitializeProcThreadAttributeList (size)");

        nint attributes = (nint)NativeMemory.Alloc(attributesSize);
        ProcessInformation child;
        try
        {
            if (!InitializeProcThreadAttributeList(attributes, 3, 0, ref attributesSize))
                throw Win32Failure("InitializeProcThreadAttributeList");
            try
            {
                AddAttribute(attributes, ProcThreadAttributeSecurityCapabilities, &capabilities, (nuint)sizeof(SecurityCapabilities));
                AddAttribute(attributes, ProcThreadAttributeHandleList, stdio, 3 * (nuint)sizeof(nint));
                // Atomic job assignment leaves no running child behind if the launcher is killed.
                AddAttribute(attributes, ProcThreadAttributeJobList, &jobHandle, (nuint)sizeof(nint));
                var startup = new StartupInfoEx
                {
                    Startup = new StartupInfo
                    {
                        Size = (uint)sizeof(StartupInfoEx),
                        Flags = StartfUseStdHandles,
                        StdInput = stdio[0],
                        StdOutput = stdio[1],
                        StdError = stdio[2],
                    },
                    Attributes = attributes,
                };
                const uint flags = CreateSuspended | BelowNormalPriorityClass | CreateUnicodeEnvironment |
                    ExtendedStartupInfoPresent | CreateNoWindow;
                fixed (char* command = commandLine, variables = environment)
                {
                    if (!CreateProcess(executable, command, 0, 0, true, flags, variables, directory, ref startup, out child))
                        throw Win32Failure("CreateProcessW (AppContainer)");
                }
            }
            finally { DeleteProcThreadAttributeList(attributes); }
        }
        finally { NativeMemory.Free((void*)attributes); }

        using var process = new SafeFileHandle(child.Process, ownsHandle: true);
        using var thread = new SafeFileHandle(child.Thread, ownsHandle: true);
        bool exited = false;
        try
        {
            if (!IsProcessInJob(process, job, out bool inJob))
                throw Win32Failure("IsProcessInJob");
            if (!inJob)
                throw new InvalidOperationException("The suspended renderer was not assigned to its job.");
            if (ResumeThread(thread) == uint.MaxValue)
                throw Win32Failure("ResumeThread");
            if (WaitForSingleObject(process, Infinite) != WaitObject0)
                throw Win32Failure("WaitForSingleObject");
            exited = true;
            if (!GetExitCodeProcess(process, out uint exitCode))
                throw Win32Failure("GetExitCodeProcess");
            return unchecked((int)exitCode);
        }
        finally
        {
            if (!exited)
            {
                _ = TerminateProcess(process, 1);
                job.Dispose();
                _ = WaitForSingleObject(process, 5000);
            }
        }
    }

    private static string BuildEnvironment(nint sid)
    {
        if (!ConvertSidToStringSid(sid, out nint sidString))
            throw Win32Failure("ConvertSidToStringSidW");
        string profile;
        try
        {
            CheckHResult(GetAppContainerFolderPath(sidString, out nint folder), "GetAppContainerFolderPath");
            try
            {
                profile = Marshal.PtrToStringUni(folder) ??
                    throw new InvalidOperationException("AppContainer storage directory unavailable.");
            }
            finally { Marshal.FreeCoTaskMem(folder); }
        }
        finally { _ = LocalFree(sidString); }

        // Supply Windows and profile paths explicitly, without using the caller's environment.
        string systemDirectory = Environment.SystemDirectory;
        string systemRoot = Path.GetDirectoryName(systemDirectory) ??
            throw new InvalidOperationException("Windows system directory unavailable.");
        string temp = Path.Combine(profile, "Temp");
        return $"APPDATA={profile}\0LOCALAPPDATA={profile}\0PATH={systemDirectory}\0SystemRoot={systemRoot}\0" +
            $"TEMP={temp}\0TMP={temp}\0USERPROFILE={profile}\0WINDIR={systemRoot}\0\0";
    }

    private static void AddAttribute(nint attributes, nuint attribute, void* value, nuint size)
    {
        if (!UpdateProcThreadAttribute(attributes, 0, attribute, value, size, 0, 0))
            throw Win32Failure($"UpdateProcThreadAttribute (0x{attribute:x})");
    }

    private static InvalidOperationException Win32Failure(string operation) =>
        new($"{operation} failed with Win32 error {Marshal.GetLastPInvokeError()}.");

    private static void CheckHResult(int result, string operation)
    {
        if (result < 0)
            throw new InvalidOperationException($"{operation} failed with HRESULT 0x{result:x8}.");
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct SecurityCapabilities
    {
        internal nint AppContainerSid, Capabilities;
        internal uint CapabilityCount, Reserved;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct BasicJobLimits
    {
        internal long PerProcessUserTimeLimit, PerJobUserTimeLimit;
        internal uint LimitFlags;
        internal nuint MinimumWorkingSetSize, MaximumWorkingSetSize;
        internal uint ActiveProcessLimit;
        internal nuint Affinity;
        internal uint PriorityClass, SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JobLimits
    {
        internal BasicJobLimits Basic;
        internal ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
        internal ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
        internal nuint ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfo
    {
        internal uint Size;
        internal nint Reserved, Desktop, Title;
        internal uint X, Y, XSize, YSize, XCountChars, YCountChars, FillAttribute, Flags;
        internal ushort ShowWindow, ReservedSize;
        internal nint ReservedBytes, StdInput, StdOutput, StdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfoEx
    {
        internal StartupInfo Startup;
        internal nint Attributes;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInformation
    {
        internal nint Process, Thread;
        internal uint ProcessId, ThreadId;
    }

    [DllImport("userenv.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int CreateAppContainerProfile(string name, string displayName, string description,
        nint capabilities, uint capabilityCount, out nint sid);

    [DllImport("userenv.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int DeleteAppContainerProfile(string name);

    [DllImport("userenv.dll", ExactSpelling = true)]
    private static extern int GetAppContainerFolderPath(nint sid, out nint folder);

    [DllImport("advapi32.dll", EntryPoint = "ConvertSidToStringSidW", ExactSpelling = true, SetLastError = true)]
    private static extern bool ConvertSidToStringSid(nint sid, out nint sidString);

    [DllImport("advapi32.dll", ExactSpelling = true)]
    private static extern nint FreeSid(nint sid);

    [DllImport("advapi32.dll", ExactSpelling = true, SetLastError = true)]
    private static extern bool OpenProcessToken(nint process, uint access, out SafeFileHandle token);

    [DllImport("advapi32.dll", ExactSpelling = true, SetLastError = true)]
    private static extern bool GetTokenInformation(SafeFileHandle token, int informationClass, void* information,
        uint length, out uint returnLength);

    [DllImport("kernel32.dll", ExactSpelling = true)]
    private static extern nint GetCurrentProcess();

    [DllImport("kernel32.dll", ExactSpelling = true)]
    private static extern nint LocalFree(nint memory);

    [DllImport("kernel32.dll", ExactSpelling = true)]
    private static extern nint GetStdHandle(int standardHandle);

    [DllImport("kernel32.dll", ExactSpelling = true)]
    private static extern uint GetFileType(nint file);

    [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true)]
    private static extern bool DuplicateHandle(nint sourceProcess, nint source, nint targetProcess,
        out SafeFileHandle target, uint access, bool inherit, uint options);

    [DllImport("kernel32.dll", EntryPoint = "CreateJobObjectW", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern SafeFileHandle CreateJobObject(nint attributes, string? name);

    [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true)]
    private static extern bool SetInformationJobObject(SafeFileHandle job, int informationClass,
        in JobLimits information, uint length);

    [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true)]
    private static extern bool QueryInformationJobObject(nint job, int informationClass,
        out JobLimits information, uint length, nint returnLength);

    [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true)]
    private static extern bool IsProcessInJob(SafeFileHandle process, SafeFileHandle job, out bool result);

    [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true)]
    private static extern bool InitializeProcThreadAttributeList(nint attributes, uint count, uint flags, ref nuint size);

    [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true)]
    private static extern bool UpdateProcThreadAttribute(nint attributes, uint flags, nuint attribute, void* value,
        nuint size, nint previousValue, nint returnSize);

    [DllImport("kernel32.dll", ExactSpelling = true)]
    private static extern void DeleteProcThreadAttributeList(nint attributes);

    [DllImport("kernel32.dll", EntryPoint = "CreateProcessW", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern bool CreateProcess(string application, char* commandLine, nint processAttributes,
        nint threadAttributes, bool inheritHandles, uint flags, char* environment, string directory,
        ref StartupInfoEx startup, out ProcessInformation information);

    [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true)]
    private static extern uint ResumeThread(SafeFileHandle thread);

    [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true)]
    private static extern uint WaitForSingleObject(SafeFileHandle handle, uint milliseconds);

    [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true)]
    private static extern bool GetExitCodeProcess(SafeFileHandle process, out uint exitCode);

    [DllImport("kernel32.dll", ExactSpelling = true)]
    private static extern bool TerminateProcess(SafeFileHandle process, uint exitCode);
}
