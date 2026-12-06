#!/usr/bin/env node
/**
 * Register the AppUserModelID that lets Windows show guardrails toasts.
 *
 * An unpackaged process has no notification identity. Windows only accepts a
 * toast for an AUMID that a Start Menu shortcut carries, so this tool creates
 * one shortcut and nothing else. Opening the shortcut prints what it is for and
 * waits for a key; deleting it unregisters the AUMID again.
 *
 * Usage:
 *   node tools/notify-setup.mjs            create the shortcut
 *   node tools/notify-setup.mjs --status   report what is registered
 *   node tools/notify-setup.mjs --remove   delete the shortcut
 *   node tools/notify-setup.mjs --json     machine-readable result
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { TOAST_AUMID, toastShortcutPath } from '../lib/toast.js';

const EXIT = { ok: 0, problems: 1, usage: 2 };

/** Windows reads the display name for an AUMID from this user key. */
const AUMID_KEY = `HKCU:\\Software\\Classes\\AppUserModelId\\${TOAST_AUMID}`;

const HELP = `guardrails notify-setup

  node tools/notify-setup.mjs            create the Start Menu shortcut
  node tools/notify-setup.mjs --status   report the current registration
  node tools/notify-setup.mjs --remove   delete the shortcut
  node tools/notify-setup.mjs --json     machine-readable output

The shortcut (${'DSH Guardrails.lnk'}) only registers AppUserModelID ${TOAST_AUMID};
it starts nothing. Remove it to stop toasts; sound and webhook keep working.
`;

/** What the shortcut prints when a person opens it. */
const OPEN_MESSAGE = [
  "Write-Host ''",
  "Write-Host 'DSH Guardrails'",
  "Write-Host 'This shortcut only gives Windows the notification identity that guardrails approval toasts need.'",
  "Write-Host 'It starts nothing. Deleting it unregisters the identity.'",
  "Write-Host ''",
  "Write-Host '本快捷方式只用于向 Windows 注册审批通知所需的身份，不会启动任何程序；删除即注销。'",
  "Write-Host ''",
  "Write-Host 'Press any key to close. 按任意键关闭。'",
  '[void][Console]::ReadKey($true)',
].join('; ');

const SHORTCUT_ARGS = `-NoProfile -ExecutionPolicy Bypass -Command "${OPEN_MESSAGE}"`;

/** Minimal IShellLink + IPropertyStore interop for the AppUserModelID property. */
const INTEROP = String.raw`
using System;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;

public static class AumidShortcut
{
    [ComImport, Guid("00021401-0000-0000-C000-000000000046")]
    public class ShellLink { }

    [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("000214F9-0000-0000-C000-000000000046")]
    public interface IShellLinkW
    {
        void GetPath([Out, MarshalAs(UnmanagedType.LPWStr)] System.Text.StringBuilder pszFile, int cch, IntPtr pfd, uint fFlags);
        void GetIDList(out IntPtr ppidl);
        void SetIDList(IntPtr pidl);
        void GetDescription([Out, MarshalAs(UnmanagedType.LPWStr)] System.Text.StringBuilder pszName, int cch);
        void SetDescription([MarshalAs(UnmanagedType.LPWStr)] string pszName);
        void GetWorkingDirectory([Out, MarshalAs(UnmanagedType.LPWStr)] System.Text.StringBuilder pszDir, int cch);
        void SetWorkingDirectory([MarshalAs(UnmanagedType.LPWStr)] string pszDir);
        void GetArguments([Out, MarshalAs(UnmanagedType.LPWStr)] System.Text.StringBuilder pszArgs, int cch);
        void SetArguments([MarshalAs(UnmanagedType.LPWStr)] string pszArgs);
        void GetHotkey(out short pwHotkey);
        void SetHotkey(short wHotkey);
        void GetShowCmd(out int piShowCmd);
        void SetShowCmd(int iShowCmd);
        void GetIconLocation([Out, MarshalAs(UnmanagedType.LPWStr)] System.Text.StringBuilder pszIconPath, int cch, out int piIcon);
        void SetIconLocation([MarshalAs(UnmanagedType.LPWStr)] string pszIconPath, int iIcon);
        void SetRelativePath([MarshalAs(UnmanagedType.LPWStr)] string pszPathRel, uint dwReserved);
        void Resolve(IntPtr hwnd, uint fFlags);
        void SetPath([MarshalAs(UnmanagedType.LPWStr)] string pszFile);
    }

    [StructLayout(LayoutKind.Sequential, Pack = 4)]
    public struct PROPERTYKEY { public Guid fmtid; public uint pid; }

    [StructLayout(LayoutKind.Sequential, Pack = 4)]
    public struct PROPVARIANT
    {
        public ushort vt; public ushort r1; public ushort r2; public ushort r3;
        public IntPtr p; public IntPtr p2;
    }

    [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99")]
    public interface IPropertyStore
    {
        void GetCount(out uint cProps);
        void GetAt(uint iProp, out PROPERTYKEY pkey);
        [PreserveSig] int GetValue(ref PROPERTYKEY key, out PROPVARIANT pv);
        [PreserveSig] int SetValue(ref PROPERTYKEY key, ref PROPVARIANT pv);
        void Commit();
    }

    static PROPERTYKEY Key()
    {
        return new PROPERTYKEY { fmtid = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"), pid = 5 };
    }

    public static void Create(string linkPath, string target, string args, string aumid)
    {
        var link = (IShellLinkW)new ShellLink();
        link.SetPath(target);
        link.SetArguments(args);
        link.SetDescription("DSH guardrails approval notifications");
        var store = (IPropertyStore)link;
        var pv = new PROPVARIANT { vt = 31, p = Marshal.StringToCoTaskMemUni(aumid) };
        var key = Key();
        store.SetValue(ref key, ref pv);
        store.Commit();
        ((IPersistFile)link).Save(linkPath, false);
        Marshal.FreeCoTaskMem(pv.p);
    }

    public static string Read(string linkPath)
    {
        var link = (IShellLinkW)new ShellLink();
        ((IPersistFile)link).Load(linkPath, 0);
        var store = (IPropertyStore)link;
        PROPVARIANT pv;
        var key = Key();
        store.GetValue(ref key, out pv);
        string value = pv.p == IntPtr.Zero ? null : Marshal.PtrToStringUni(pv.p);
        if (pv.p != IntPtr.Zero) Marshal.FreeCoTaskMem(pv.p);
        return value;
    }
}
`;

function quote(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

/**
 * Run one action inside PowerShell and read the JSON it writes.
 * @param {'create'|'remove'|'status'} action
 * @param {string} linkPath
 * @returns {{exists: boolean, aumid: string|null, registry: boolean, error?: string}}
 */
function runAction(action, linkPath) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-notify-setup-'));
  const resultPath = join(dir, 'result.json');
  const scriptPath = join(dir, 'setup.ps1');
  const target = `${process.env.SystemRoot ?? 'C:\\Windows'}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
  const script = [
    '$ErrorActionPreference = "Stop"',
    "$cs = @'",
    INTEROP,
    "'@",
    'Add-Type -TypeDefinition $cs -Language CSharp',
    `$link = ${quote(linkPath)}`,
    `$key = ${quote(AUMID_KEY)}`,
    `$action = ${quote(action)}`,
    'if ($action -eq "create") {',
    `  [AumidShortcut]::Create($link, ${quote(target)}, ${quote(SHORTCUT_ARGS)}, ${quote(TOAST_AUMID)})`,
    '  New-Item -Path $key -Force | Out-Null',
    `  Set-ItemProperty -Path $key -Name DisplayName -Value ${quote('DSH Guardrails')}`,
    '  Set-ItemProperty -Path $key -Name ShowInSettings -Value 1 -Type DWord',
    '} elseif ($action -eq "remove") {',
    '  if (Test-Path -LiteralPath $link) { Remove-Item -LiteralPath $link -Force }',
    '  if (Test-Path $key) { Remove-Item -Path $key -Recurse -Force }',
    '}',
    '$result = [ordered]@{ exists = (Test-Path -LiteralPath $link); aumid = $null; registry = (Test-Path $key) }',
    'if ($result.exists) { $result.aumid = [AumidShortcut]::Read($link) }',
    `$result | ConvertTo-Json -Compress | Set-Content -LiteralPath ${quote(resultPath)} -Encoding UTF8`,
  ].join('\n');
  // Windows PowerShell 5.1 reads a BOM-less file as ANSI and mangles the
  // Chinese line of the message, so this one file is written with a BOM.
  writeFileSync(scriptPath, `\ufeff${script}`, 'utf8');

  try {
    const child = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath], {
      stdio: 'inherit',
      windowsHide: true,
    });
    if (child.error) return { exists: false, aumid: null, registry: false, error: child.error.message };
    if (child.status !== 0) return { exists: false, aumid: null, registry: false, error: `powershell exited ${child.status}` };
    if (!existsSync(resultPath)) return { exists: false, aumid: null, registry: false, error: 'no result file' };
    const parsed = JSON.parse(readFileSync(resultPath, 'utf8').replace(/^\ufeff/, ''));
    return {
      exists: parsed.exists === true,
      aumid: typeof parsed.aumid === 'string' ? parsed.aumid : null,
      registry: parsed.registry === true,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function main(argv) {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(HELP);
    return EXIT.ok;
  }
  const json = argv.includes('--json');
  const unknown = argv.filter((arg) => !['--status', '--remove', '--create', '--json', '--help', '-h'].includes(arg));
  if (unknown.length > 0) {
    process.stderr.write(`unknown option: ${unknown[0]}\n\n${HELP}`);
    return EXIT.usage;
  }
  const action = argv.includes('--remove') ? 'remove' : argv.includes('--status') ? 'status' : 'create';
  const linkPath = toastShortcutPath();

  const result = runAction(action, linkPath);
  const registered = result.exists && result.aumid === TOAST_AUMID && result.registry;

  if (json) {
    process.stdout.write(`${JSON.stringify({ action, path: linkPath, exists: result.exists, aumid: result.aumid, registry: result.registry, registered, error: result.error ?? null }, null, 2)}\n`);
  } else {
    const lines = [
      `guardrails notify-setup`,
      `shortcut: ${linkPath}`,
      `exists:   ${result.exists}`,
      `aumid:    ${result.aumid ?? '(none)'}`,
      `registry: ${result.registry}`,
    ];
    if (result.error !== undefined) lines.push(`error:    ${result.error}`);
    lines.push(action === 'remove'
      ? (result.exists || result.registry ? 'result:   still registered; run again' : 'result:   removed')
      : (registered ? 'result:   registered; toasts can be shown' : 'result:   not registered'));
    process.stdout.write(`${lines.join('\n')}\n`);
  }

  if (result.error !== undefined) return EXIT.problems;
  if (action === 'remove') return result.exists || result.registry ? EXIT.problems : EXIT.ok;
  return registered ? EXIT.ok : EXIT.problems;
}

process.exitCode = main(process.argv.slice(2));
