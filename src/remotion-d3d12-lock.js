'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const LOCK_NAME = 'relay-remotion-d3d12-maintenance.lock';

// Windows PowerShell supplies the .NET Framework overload that atomically sets
// the private ACL at creation. Release marks the held handle for deletion.
const helper = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::WriteLine('STARTED')
# Load the inbox module directly instead of searching PSModulePath.
Import-Module -Name ([IO.Path]::Combine($PSHOME, 'Modules\Microsoft.PowerShell.Utility\Microsoft.PowerShell.Utility.psd1'))
[Console]::WriteLine('MODULE_LOADED')
Microsoft.PowerShell.Utility\Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using Microsoft.Win32.SafeHandles;

public static class RelayMaintenanceLock {
    [StructLayout(LayoutKind.Sequential)]
    private struct Info {
        public uint Attributes, CreateLow, CreateHigh, AccessLow, AccessHigh, WriteLow, WriteHigh;
        public uint Volume, SizeHigh, SizeLow, Links, IdHigh, IdLow;
    }

    [DllImport("kernel32.dll", SetLastError=true)]
    private static extern bool GetFileInformationByHandle(SafeFileHandle handle, out Info info);

    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    private static extern uint GetFinalPathNameByHandle(SafeFileHandle handle, StringBuilder name, uint capacity, uint flags);

    [DllImport("kernel32.dll", SetLastError=true)]
    private static extern bool SetFileInformationByHandle(SafeFileHandle handle, int kind, ref byte disposition, uint size);

    private static void CheckParent(string path) {
        for (DirectoryInfo item = new FileInfo(path).Directory; item != null; item = item.Parent) {
            if (!item.Exists || (item.Attributes & FileAttributes.ReparsePoint) != 0)
                throw new IOException("maintenance lock directory is missing or redirected");
        }
    }

    private static Info Check(FileStream stream, string path, SecurityIdentifier sid) {
        CheckParent(path);
        SafeFileHandle handle = stream.SafeFileHandle;
        StringBuilder name = new StringBuilder(1024);
        uint count = GetFinalPathNameByHandle(handle, name, (uint)name.Capacity, 0);
        if (count == 0 || count >= name.Capacity || !String.Equals(name.ToString(), @"\\?\" + path, StringComparison.OrdinalIgnoreCase))
            throw new IOException("maintenance lock path is not canonical");
        Info info;
        if (!GetFileInformationByHandle(handle, out info)) throw new Win32Exception(Marshal.GetLastWin32Error());
        if (info.Links != 1 || (info.Attributes & (uint)(FileAttributes.ReparsePoint | FileAttributes.Directory)) != 0)
            throw new IOException("maintenance lock is not a single-link regular file");
        FileSecurity security = stream.GetAccessControl();
        AuthorizationRuleCollection rules = security.GetAccessRules(true, true, typeof(SecurityIdentifier));
        if (!security.AreAccessRulesProtected || !sid.Equals(security.GetOwner(typeof(SecurityIdentifier))) || rules.Count != 1)
            throw new IOException("maintenance lock ACL is not private");
        FileSystemAccessRule rule = (FileSystemAccessRule)rules[0];
        if (rule.IsInherited || !sid.Equals(rule.IdentityReference) || rule.AccessControlType != AccessControlType.Allow ||
            rule.FileSystemRights != FileSystemRights.FullControl)
            throw new IOException("maintenance lock ACL does not match its owner");
        return info;
    }

    public static void Run(string file, string owner, string lockName) {
        if (String.IsNullOrEmpty(file)) {
            string common = Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData);
            if (String.IsNullOrEmpty(common) || !Path.IsPathRooted(common))
                throw new IOException("Windows common application data directory is unavailable");
            file = Path.Combine(common, lockName);
        }
        string path = Path.GetFullPath(file);
        CheckParent(path);
        SecurityIdentifier sid = WindowsIdentity.GetCurrent().User;
        FileSecurity security = new FileSecurity();
        security.SetOwner(sid);
        security.SetAccessRuleProtection(true, false);
        security.AddAccessRule(new FileSystemAccessRule(sid, FileSystemRights.FullControl, AccessControlType.Allow));
        using (FileStream stream = new FileStream(path, FileMode.CreateNew, FileSystemRights.FullControl,
                 FileShare.Read, 4096, FileOptions.WriteThrough, security)) {
            Info created = Check(stream, path, sid);
            byte[] record = Encoding.ASCII.GetBytes(owner + "\n");
            stream.Write(record, 0, record.Length);
            stream.Flush(true);
            Console.WriteLine("LOCKED");
            if (Console.ReadLine() != "release") return;
            Info current = Check(stream, path, sid);
            stream.Position = 0;
            byte[] proof = new byte[record.Length];
            if (created.Volume != current.Volume || created.IdHigh != current.IdHigh || created.IdLow != current.IdLow ||
                stream.Length != record.Length || stream.Read(proof, 0, proof.Length) != proof.Length ||
                Encoding.ASCII.GetString(proof) != owner + "\n")
                throw new IOException("maintenance lock identity or owner record changed");
            byte delete = 1;
            // FileDispositionInfo = 4. No fallback opens or deletes by pathname.
            if (!SetFileInformationByHandle(stream.SafeFileHandle, 4, ref delete, 1))
                throw new Win32Exception(Marshal.GetLastWin32Error());
        }
        try {
            File.GetAttributes(path);
        } catch (FileNotFoundException) {
            Console.WriteLine("RELEASED");
            return;
        }
        throw new IOException("maintenance lock absence could not be confirmed");
    }
}
'@
[Console]::WriteLine('COMPILED')
[RelayMaintenanceLock]::Run($env:RELAY_D3D12_LOCK_FILE, $env:RELAY_D3D12_LOCK_OWNER, $env:RELAY_D3D12_LOCK_NAME)
`;

async function acquireMaintenanceLock(owner, file) {
  assert.equal(process.platform, 'win32');
  assert.match(owner, /^relay-remotion-d3d12-[0-9a-f-]{36}$/);
  if (file === undefined) {
    // Older versions left the marker under the user's temp directory.
    // Preserve this user's outstanding quarantine across the migration.
    try {
      fs.lstatSync(path.join(os.tmpdir(), LOCK_NAME));
      throw new Error('legacy maintenance lock requires supervised recovery');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  } else {
    assert.ok(path.isAbsolute(file));
  }
  const windows = 'C:\\Windows';
  const system = path.join(windows, 'System32');
  const powershell = path.join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  // Keep the release pipe open for Console.ReadLine without letting the
  // Windows PowerShell host wait for pipeline input before running the helper.
  const child = spawn(powershell, ['-NoProfile', '-NonInteractive', '-InputFormat', 'None',
    '-EncodedCommand', Buffer.from(helper, 'utf16le').toString('base64')], {
    cwd: system, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    env: { SystemRoot: windows, WINDIR: windows, PATH: system, TEMP: os.tmpdir(), TMP: os.tmpdir(),
      RELAY_D3D12_LOCK_NAME: LOCK_NAME, RELAY_D3D12_LOCK_FILE: file, RELAY_D3D12_LOCK_OWNER: owner },
  });
  let output = '', ended = false, finishing = false;
  child.once('exit', () => { ended = true; });
  const closed = new Promise(resolve => {
    child.once('close', status => { ended = true; resolve(status); });
  });
  child.stdin.on('error', () => {});
  child.stderr.resume();

  function stop() {
    try { child.kill('SIGKILL'); } catch {}
    for (const pipe of [child.stdin, child.stdout, child.stderr]) pipe.destroy();
    child.unref();
  }
  return new Promise((resolve, reject) => {
    let waiting = true;
    let deadline, phase;
    const fail = message => {
      if (!waiting) return;
      waiting = false;
      clearTimeout(deadline);
      stop();
      reject(new Error(message));
    };
    const setDeadline = (nextPhase, timeout) => {
      if (phase === nextPhase) return;
      clearTimeout(deadline);
      phase = nextPhase;
      deadline = setTimeout(() => {
        let detail = phase;
        if (phase === 'helper preparation') {
          detail = /^STARTED\r?\nMODULE_LOADED\r?\n/.test(output) ? 'helper compilation' : 'PowerShell module loading';
        }
        fail(`maintenance lock acquisition could not be confirmed during ${detail}`);
      }, timeout);
    };
    setDeadline('PowerShell startup', 12000);
    const unavailable = () => fail('maintenance lock unavailable or already held');
    child.once('error', unavailable);
    child.once('exit', unavailable);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      output += chunk;
      if (output.length > 64) {
        if (waiting) unavailable();
        else stop();
        return;
      }
      if (!waiting) return;
      if (!/^STARTED\r?\nMODULE_LOADED\r?\nCOMPILED\r?\nLOCKED\r?\n$/.test(output)) {
        if (/^STARTED\r?\nMODULE_LOADED\r?\nCOMPILED\r?\n/.test(output)) setDeadline('file acquisition', 12000);
        else if (/^STARTED\r?\n/.test(output)) setDeadline('helper preparation', 90000);
        return;
      }
      waiting = false;
      clearTimeout(deadline);
      resolve({
        get held() { return !ended && !finishing; },
        async finish(release) {
          if (finishing) return false;
          finishing = true;
          child.stdin.end(release ? 'release\n' : undefined);
          let timer;
          const status = await Promise.race([closed, new Promise(done => { timer = setTimeout(() => { stop(); done(null); }, 5000); })]);
          clearTimeout(timer);
          return status === 0 && /^STARTED\r?\nMODULE_LOADED\r?\nCOMPILED\r?\nLOCKED\r?\nRELEASED\r?\n$/.test(output);
        },
      });
    });
  });
}

module.exports = { acquireMaintenanceLock };
