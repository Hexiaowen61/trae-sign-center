# Locate the WorkBuddy at-rest protector key from the running client's memory (read-only).
#
# Purpose: decrypt $wbEncrypted fields in
#          %LOCALAPPDATA%\CodeBuddyExtension\Data\Public\auth\*.info
# Output:  status only (no key/token is printed); the matched protector key is
#          written as hex to -OutFile and the caller deletes it immediately.
#
# Flow:
#   1. read the static-v1 slot of ~/.workbuddy/keyblob for protectorKeyId;
#   2. scan WorkBuddy process memory for atRestSecretKey candidates;
#   3. key = SHA256(candidate), keyId = SHA256(key)[:16], compare strictly;
#   4. on match: write key to -OutFile (and a DPAPI cache), exit 0.

param(
    [string]$KeyblobPath = (Join-Path $env:USERPROFILE '.workbuddy\keyblob'),
    [string]$OutFile = (Join-Path $env:TEMP ('wb-prot-' + [guid]::NewGuid().ToString('N') + '.key')),
    [string]$CacheFile = (Join-Path (Split-Path -Parent $PSScriptRoot) '.cache\workbuddy-protector.bin')
)

$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class WbMemScan
{
    const int PROCESS_QUERY_INFORMATION = 0x0400;
    const int PROCESS_VM_READ = 0x0010;
    const uint MEM_COMMIT = 0x1000;
    const uint PAGE_NOACCESS = 0x01;
    const uint PAGE_GUARD = 0x100;

    [StructLayout(LayoutKind.Sequential)]
    struct MEMORY_BASIC_INFORMATION
    {
        public IntPtr BaseAddress;
        public IntPtr AllocationBase;
        public uint AllocationProtect;
        public IntPtr RegionSize;
        public uint State;
        public uint Protect;
        public uint Type;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr OpenProcess(int access, bool inherit, int pid);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr handle);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr VirtualQueryEx(IntPtr hProcess, IntPtr lpAddress, out MEMORY_BASIC_INFORMATION lpBuffer, IntPtr dwLength);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool ReadProcessMemory(IntPtr hProcess, IntPtr lpAddress, byte[] lpBuffer, IntPtr nSize, out IntPtr lpNumberOfBytesRead);

    public class ScanResult
    {
        public List<string> Seeds = new List<string>();
        public long BytesRead = 0;
        public int Regions = 0;
    }

    public static ScanResult Scan(int pid, string marker, bool wide)
    {
        ScanResult result = new ScanResult();
        IntPtr h = OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, false, pid);
        if (h == IntPtr.Zero) return result;

        try
        {
            byte[] m = wide ? Encoding.Unicode.GetBytes(marker) : Encoding.ASCII.GetBytes(marker);
            long addr = 0;
            long max = 0x7FFFFFFFFFFF;
            int mbiSize = Marshal.SizeOf(typeof(MEMORY_BASIC_INFORMATION));

            while (addr >= 0 && addr < max)
            {
                MEMORY_BASIC_INFORMATION mbi;
                if (VirtualQueryEx(h, new IntPtr(addr), out mbi, new IntPtr(mbiSize)) == IntPtr.Zero) break;

                long regionSize = mbi.RegionSize.ToInt64();
                if (regionSize <= 0) break;

                if (mbi.State == MEM_COMMIT && (mbi.Protect & PAGE_GUARD) == 0 && (mbi.Protect & PAGE_NOACCESS) == 0)
                {
                    result.Regions++;
                    ScanRegion(h, mbi.BaseAddress, regionSize, m, wide, result);
                }

                long next = mbi.BaseAddress.ToInt64() + regionSize;
                if (next <= addr) break;
                addr = next;
            }
        }
        finally
        {
            CloseHandle(h);
        }

        return result;
    }

    static void ScanRegion(IntPtr h, IntPtr baseAddr, long size, byte[] marker, bool wide, ScanResult result)
    {
        const int chunk = 4 * 1024 * 1024;
        int overlap = marker.Length + 256;
        long offset = 0;

        while (offset < size)
        {
            int toRead = (int)Math.Min((long)(chunk + overlap), size - offset);
            if (toRead <= 0) break;

            byte[] buffer = new byte[toRead];
            IntPtr read;
            if (!ReadProcessMemory(h, new IntPtr(baseAddr.ToInt64() + offset), buffer, new IntPtr(toRead), out read)) break;

            int n = read.ToInt32();
            if (n <= 0) break;
            result.BytesRead += n;

            int idx = IndexOf(buffer, n, marker, 0);
            while (idx >= 0)
            {
                string seed = ExtractValue(buffer, n, idx + marker.Length, wide);
                if (seed != null && !result.Seeds.Contains(seed)) result.Seeds.Add(seed);
                idx = IndexOf(buffer, n, marker, idx + 1);
            }

            if (n < toRead) break;
            offset += chunk;
        }
    }

    static int IndexOf(byte[] haystack, int haystackLength, byte[] needle, int start)
    {
        int limit = haystackLength - needle.Length;
        for (int i = start; i <= limit; i++)
        {
            bool match = true;
            for (int j = 0; j < needle.Length; j++)
            {
                if (haystack[i + j] != needle[j]) { match = false; break; }
            }
            if (match) return i;
        }
        return -1;
    }

    static string ExtractValue(byte[] buffer, int length, int start, bool wide)
    {
        int step = wide ? 2 : 1;
        int p = start;
        int limit = Math.Min(length, start + 512);

        // skip to the colon and quote, then locate the value
        while (p + step <= limit && buffer[p] != (byte)':') p += step;
        if (p + step > limit) return null;
        p += step;
        while (p + step <= limit && buffer[p] != (byte)'"') p += step;
        if (p + step > limit) return null;
        p += step;

        int valueStart = p;
        while (p + step <= limit && p - valueStart < 64 * step)
        {
            byte c = buffer[p];
            bool ok = (c >= (byte)'A' && c <= (byte)'Z')
                || (c >= (byte)'a' && c <= (byte)'z')
                || (c >= (byte)'0' && c <= (byte)'9')
                || c == (byte)'+' || c == (byte)'/' || c == (byte)'=';
            if (!ok) break;
            p += step;
        }

        int charCount = (p - valueStart) / step;
        if (charCount != 44) return null;

        byte[] raw = new byte[charCount];
        for (int i = 0; i < charCount; i++) raw[i] = buffer[valueStart + i * step];
        return Encoding.ASCII.GetString(raw);
    }
}
"@

$kb = Get-Content $KeyblobPath -Raw -ErrorAction Stop | ConvertFrom-Json
$slot = $kb.slots | Where-Object { $_.type -eq 'static-v1' } | Select-Object -First 1
if (-not $slot) { Write-Output 'ERROR: keyblob has no static-v1 slot'; exit 2 }

$targetKeyId = [string]$slot.protectorKeyId
$sha = [System.Security.Cryptography.SHA256]::Create()

function Get-KeyIdHex([byte[]]$key) {
    return ([System.BitConverter]::ToString($sha.ComputeHash($key)) -replace '-', '').ToLowerInvariant().Substring(0, 16)
}

function Save-KeyFile([byte[]]$key) {
    $hex = ([System.BitConverter]::ToString($key) -replace '-', '').ToLowerInvariant()
    [System.IO.File]::WriteAllText($OutFile, $hex, (New-Object System.Text.UTF8Encoding($false)))
}

# Protector key cache: DPAPI-protected for the current Windows user, never plaintext
function Save-KeyCache([byte[]]$key) {
    try {
        Add-Type -AssemblyName System.Security
        $dir = Split-Path -Parent $CacheFile
        if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
        $blob = [System.Security.Cryptography.ProtectedData]::Protect($key, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
        [System.IO.File]::WriteAllBytes($CacheFile, $blob)
    } catch {
        # cache failure must not break this extraction
    }
}

# 1) try the cache first so extraction works when the client is not running
if (Test-Path $CacheFile) {
    try {
        Add-Type -AssemblyName System.Security
        $cached = [System.Security.Cryptography.ProtectedData]::Unprotect([System.IO.File]::ReadAllBytes($CacheFile), $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
        if ((Get-KeyIdHex $cached) -eq $targetKeyId) {
            Save-KeyFile $cached
            Write-Output ("OK: cached protector key used (keyId={0})" -f $targetKeyId)
            exit 0
        }
        Remove-Item $CacheFile -Force -ErrorAction SilentlyContinue
    } catch {
        Remove-Item $CacheFile -Force -ErrorAction SilentlyContinue
    }
}

# 2) scan the running client's memory
$procs = @(Get-Process -Name WorkBuddy -ErrorAction SilentlyContinue)
if ($procs.Count -eq 0) { Write-Output 'ERROR: WorkBuddy is not running and no valid cached key'; exit 4 }

$totalBytes = 0
$seeds = New-Object System.Collections.Generic.List[string]

foreach ($proc in $procs) {
    foreach ($wide in @($false, $true)) {
        try {
            $scan = [WbMemScan]::Scan($proc.Id, 'atRestSecretKey', $wide)
            $totalBytes += $scan.BytesRead
            foreach ($s in $scan.Seeds) { if (-not $seeds.Contains($s)) { $seeds.Add($s) } }
        } catch {
            # skip processes we cannot open or that have exited
        }
    }
}

if ($seeds.Count -eq 0) {
    Write-Output ("ERROR: secret marker not found (scanned {0:N0} MB)" -f ($totalBytes / 1MB))
    exit 3
}

foreach ($seed in $seeds) {
    $key = $sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($seed))
    if ((Get-KeyIdHex $key) -eq $targetKeyId) {
        Save-KeyFile $key
        Save-KeyCache $key
        Write-Output ("OK: protector key located (keyId={0})" -f $targetKeyId)
        exit 0
    }
}

Write-Output ("ERROR: {0} candidates found but keyId mismatch" -f $seeds.Count)
exit 3
