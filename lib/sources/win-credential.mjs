import { execFile } from 'node:child_process';

// 读 Windows 凭据管理器里一条通用凭据的内容（CredReadW，只读，不弹窗）。
// 结果只返回给调用方在内存里使用；失败一律返回 undefined，不带原因细节。
const script = target => `$ErrorActionPreference='Stop'
$sig=@'
using System;using System.Runtime.InteropServices;
public class UsageLeftCred{
[StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)]
public struct CREDENTIAL{public int Flags;public int Type;public string TargetName;public string Comment;public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;public int CredentialBlobSize;public IntPtr CredentialBlob;public int Persist;public int AttributeCount;public IntPtr Attributes;public string TargetAlias;public string UserName;}
[DllImport("advapi32.dll",CharSet=CharSet.Unicode,SetLastError=true)]public static extern bool CredReadW(string target,int type,int flags,out IntPtr credPtr);
[DllImport("advapi32.dll")]public static extern void CredFree(IntPtr cred);
public static string Read(string t){IntPtr p;if(!CredReadW(t,1,0,out p))return "";try{var c=(CREDENTIAL)Marshal.PtrToStructure(p,typeof(CREDENTIAL));if(c.CredentialBlobSize<=0)return "";var b=new byte[c.CredentialBlobSize];Marshal.Copy(c.CredentialBlob,b,0,b.Length);return Convert.ToBase64String(b);}finally{CredFree(p);}}}
'@
Add-Type -TypeDefinition $sig -Language CSharp
[Console]::Out.Write([UsageLeftCred]::Read('${target.replace(/'/g, "''")}'))`;

export function readWindowsCredential(target, { platform = process.platform, run = execFile } = {}) {
  if (platform !== 'win32' || typeof target !== 'string' || !target) return Promise.resolve(undefined);
  return new Promise(resolve => {
    run('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script(target), 'utf16le').toString('base64')],
      { encoding: 'utf8', timeout: 20000, windowsHide: true, maxBuffer: 1024 * 1024 }, (error, stdout) => {
        const text = String(stdout || '').trim();
        if (error || !/^[A-Za-z0-9+/=]+$/.test(text)) return resolve(undefined);
        const blob = Buffer.from(text, 'base64');
        resolve(blob.length ? blob : undefined);
      });
  });
}
