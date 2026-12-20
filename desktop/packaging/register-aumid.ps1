param([string]$Exe,[string]$Aumid="ai.lingxi.desktop",[string]$LinkPath)
if (-not $LinkPath) { $LinkPath = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Lingxi.lnk' }
if (-not $Exe -or -not (Test-Path $Exe)) { throw "Lingxi executable not found: $Exe" }
Add-Type -AssemblyName System.Runtime.WindowsRuntime -ErrorAction SilentlyContinue
$src = @"
using System;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
public static class AumidHelper {
  [StructLayout(LayoutKind.Sequential, Pack=4)]
  public struct PROPERTYKEY { public Guid fmtid; public uint pid; }
  [StructLayout(LayoutKind.Sequential)]
  public struct PROPVARIANT { public ushort vt; public ushort r1; public ushort r2; public ushort r3; public IntPtr p; public IntPtr p2; }
  [ComImport, Guid("886d8eeb-8cf2-4446-8d02-cdba1dbdcf99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IPropertyStore {
    void GetCount(out uint c);
    void GetAt(uint i, out PROPERTYKEY k);
    void GetValue(ref PROPERTYKEY k, out PROPVARIANT v);
    void SetValue(ref PROPERTYKEY k, ref PROPVARIANT v);
    void Commit();
  }
  [DllImport("shell32.dll", CharSet=CharSet.Unicode)]
  static extern int SHGetPropertyStoreFromParsingName(string path, IntPtr reserved, uint flags, ref Guid iid, out IPropertyStore store);
  public static void Set(string path, string aumid) {
    Guid iid = new Guid("886d8eeb-8cf2-4446-8d02-cdba1dbdcf99");
    IPropertyStore store; int hr = SHGetPropertyStoreFromParsingName(path, IntPtr.Zero, 2, ref iid, out store);
    if (hr != 0) throw new Exception("SHGetPropertyStoreFromParsingName hr=0x" + hr.ToString("X8"));
    PROPERTYKEY k = new PROPERTYKEY(); k.fmtid = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"); k.pid = 5;
    PROPVARIANT v = new PROPVARIANT(); v.vt = 31; v.p = Marshal.StringToCoTaskMemUni(aumid);
    store.SetValue(ref k, ref v); store.Commit();
    Marshal.FreeCoTaskMem(v.p);
  }
}
"@
Add-Type -TypeDefinition $src -Language CSharp
$dir = Split-Path -Parent $LinkPath; if(!(Test-Path $dir)){ New-Item -ItemType Directory -Path $dir -Force | Out-Null }
$ws = New-Object -ComObject WScript.Shell
$sc = $ws.CreateShortcut($LinkPath); $sc.TargetPath = $Exe; $sc.WorkingDirectory = Split-Path -Parent $Exe; $sc.Description = "Lingxi local assistant"; $sc.Save()
[AumidHelper]::Set($LinkPath, $Aumid)
"shortcut=$LinkPath aumid=$Aumid"
