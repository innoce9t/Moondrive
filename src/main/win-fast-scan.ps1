# Moondrive fast Windows enumerator.
#
# Walks a directory tree with FindFirstFileExW (FindExInfoBasic + LARGE_FETCH),
# which returns each entry's size and timestamps straight from the directory
# listing - no per-file open/stat - and streams a compact line protocol to stdout:
#
#   D <tab> id <tab> parentId <tab> mtimeMs <tab> name     (directory entered)
#   F <tab> parentId <tab> size <tab> mtimeMs <tab> atimeMs <tab> name
#   E <tab> id                                              (directory finished)
#   X <tab> id                                              (directory unreadable)
#
# The C# helper is compiled once and cached as a DLL next to the settings file.
param(
  [Parameter(Mandatory = $true)][string]$Root,
  [Parameter(Mandatory = $true)][string]$DllPath,
  [string]$SkipNames = '',
  [int]$FollowLinks = 0
)

$ErrorActionPreference = 'Stop'

$source = @'
using System;
using System.IO;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class MoondriveFastScan {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct WIN32_FIND_DATAW {
    public uint dwFileAttributes;
    // FILETIMEs are pairs of DWORDs (4-byte aligned), not 8-byte longs.
    public uint ftCreationLow, ftCreationHigh;
    public uint ftAccessLow, ftAccessHigh;
    public uint ftWriteLow, ftWriteHigh;
    public uint nFileSizeHigh;
    public uint nFileSizeLow;
    public uint dwReserved0;
    public uint dwReserved1;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string cFileName;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 14)] public string cAlternateFileName;
  }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr FindFirstFileExW(string lpFileName, int fInfoLevelId, out WIN32_FIND_DATAW lpFindFileData,
                                        int fSearchOp, IntPtr lpSearchFilter, int dwAdditionalFlags);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool FindNextFileW(IntPtr hFindFile, out WIN32_FIND_DATAW lpFindFileData);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool FindClose(IntPtr hFindFile);

  const uint ATTR_DIRECTORY = 0x10;
  const uint ATTR_REPARSE = 0x400;
  const int FindExInfoBasic = 1;
  const int FIND_FIRST_EX_LARGE_FETCH = 2;
  static readonly IntPtr INVALID = new IntPtr(-1);
  const long EPOCH_DIFF = 116444736000000000L; // 1601 -> 1970 in 100ns ticks

  static long ToMs(uint lo, uint hi) {
    long ft = ((long)hi << 32) | lo;
    return ft <= EPOCH_DIFF ? 0 : (ft - EPOCH_DIFF) / 10000;
  }

  static string Clean(string s) {
    // Tabs/newlines are legal in some file names; they would break the protocol.
    if (s.IndexOf('\t') < 0 && s.IndexOf('\n') < 0 && s.IndexOf('\r') < 0) return s;
    return s.Replace('\t', ' ').Replace('\n', ' ').Replace('\r', ' ');
  }

  struct Frame { public string Path; public long Id; public bool Exited; }

  public static void Run(string root, string skipNames, bool followLinks) {
    var skip = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
    foreach (var s in skipNames.Split('|')) if (s.Length > 0) skip.Add(s);

    var stdout = Console.OpenStandardOutput();
    var w = new StreamWriter(stdout, new UTF8Encoding(false), 1 << 16);
    w.NewLine = "\n";

    long nextId = 1;
    var stack = new Stack<Frame>();
    w.Write("D\t0\t-1\t0\t"); w.Write(Clean(root)); w.Write('\n');
    stack.Push(new Frame { Path = root.TrimEnd('\\'), Id = 0 });

    var subdirs = new List<Frame>();
    while (stack.Count > 0) {
      var f = stack.Pop();
      if (f.Exited) { w.Write("E\t"); w.Write(f.Id); w.Write('\n'); continue; }
      // Re-push as an "exit" marker so E is written after all descendants.
      stack.Push(new Frame { Path = f.Path, Id = f.Id, Exited = true });

      string query = (f.Path.StartsWith(@"\\") ? @"\\?\UNC\" + f.Path.Substring(2) : @"\\?\" + f.Path) + @"\*";
      WIN32_FIND_DATAW d;
      IntPtr h = FindFirstFileExW(query, FindExInfoBasic, out d, 0, IntPtr.Zero, FIND_FIRST_EX_LARGE_FETCH);
      if (h == INVALID) { w.Write("X\t"); w.Write(f.Id); w.Write('\n'); continue; }
      subdirs.Clear();
      try {
        do {
          string name = d.cFileName;
          if (name == "." || name == "..") continue;
          bool isDir = (d.dwFileAttributes & ATTR_DIRECTORY) != 0;
          bool isLink = (d.dwFileAttributes & ATTR_REPARSE) != 0;
          if (isDir) {
            if (isLink && !followLinks) continue;
            if (skip.Contains(name)) continue;
            long id = nextId++;
            string child = f.Path + "\\" + name;
            w.Write("D\t"); w.Write(id); w.Write('\t'); w.Write(f.Id); w.Write('\t');
            w.Write(ToMs(d.ftWriteLow, d.ftWriteHigh)); w.Write('\t'); w.Write(Clean(name)); w.Write('\n');
            subdirs.Add(new Frame { Path = child, Id = id });
          } else {
            if (isLink && !followLinks) continue;
            long size = ((long)d.nFileSizeHigh << 32) | d.nFileSizeLow;
            w.Write("F\t"); w.Write(f.Id); w.Write('\t'); w.Write(size); w.Write('\t');
            w.Write(ToMs(d.ftWriteLow, d.ftWriteHigh)); w.Write('\t'); w.Write(ToMs(d.ftAccessLow, d.ftAccessHigh)); w.Write('\t');
            w.Write(Clean(name)); w.Write('\n');
          }
        } while (FindNextFileW(h, out d));
      } finally { FindClose(h); }
      // Push in reverse so subdirectories are visited in listing order.
      for (int i = subdirs.Count - 1; i >= 0; i--) stack.Push(subdirs[i]);
    }
    w.Flush();
  }
}
'@

if (-not ('MoondriveFastScan' -as [type])) {
  $loaded = $false
  if (Test-Path -LiteralPath $DllPath) {
    try { Add-Type -LiteralPath $DllPath; $loaded = $true } catch { $loaded = $false }
  }
  if (-not $loaded) {
    $dir = Split-Path -Parent $DllPath
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
    try {
      Add-Type -TypeDefinition $source -Language CSharp -OutputAssembly $DllPath -OutputType Library
      Add-Type -LiteralPath $DllPath
    } catch {
      # Could not write the cache (e.g. locked); compile in memory instead.
      Add-Type -TypeDefinition $source -Language CSharp
    }
  }
}

[MoondriveFastScan]::Run($Root, $SkipNames, [bool]$FollowLinks)
