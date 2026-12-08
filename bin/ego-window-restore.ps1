# ego-window-restore.ps1 — 把 ego lite 的浏览器窗口从「最小化」拉回可见
#
# 背景：ego lite 窗口一旦最小化，填单会集体假死 ——
#   ① 截图报 "Cannot capture a screenshot while the window is minimized."
#   ② page.fill / page.mouse.click 超时：Input.dispatchMouseEvent 挂起
#   ③ page.waitForFileChooser 不触发
#   ④ 选择器型判据读不到元素
# 填单前先跑本脚本把窗口拉回可见状态。
#
# 用法：pwsh -NoProfile -File bin/ego-window-restore.ps1
#   退出码：0 = 脚本正常执行
#           2 = 没有找到 ego 进程

param()

$ErrorActionPreference = 'Stop'

Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class PkEgoWinRestore {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr p);
  [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(IntPtr h, out int pid);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  public const int SW_RESTORE = 9;
  public const int SW_SHOW = 5;
}
"@

$egoPids = @(Get-Process -Name 'ego' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)
if (-not $egoPids) { Write-Output 'NO_EGO_PROCESS'; exit 2 }

$found = New-Object System.Collections.ArrayList

# 跳过 IME 辅助窗口，避免干扰输入法状态
$IME_HELPERS = @('Default IME', 'MSCTFIME UI', 'HintWnd', 'Chatterfly_TSF_UI')

$cb = [PkEgoWinRestore+EnumWindowsProc]{
  param($h, $l)
  $procId = 0
  [void][PkEgoWinRestore]::GetWindowThreadProcessId($h, [ref]$procId)
  if ($egoPids -contains $procId) {
    $len = [PkEgoWinRestore]::GetWindowTextLength($h)
    $sb = New-Object System.Text.StringBuilder ($len + 2)
    if ($len -gt 0) { [void][PkEgoWinRestore]::GetWindowText($h, $sb, $sb.Capacity) }
    [void]$found.Add([pscustomobject]@{
      Hwnd      = $h
      ProcId    = $procId
      Title     = $sb.ToString()
      Visible   = [PkEgoWinRestore]::IsWindowVisible($h)
      Minimized = [PkEgoWinRestore]::IsIconic($h)
    })
  }
  return $true
}
[void][PkEgoWinRestore]::EnumWindows($cb, [IntPtr]::Zero)

if ($found.Count -eq 0) { Write-Output ('NO_EGO_WINDOW (ego pids=' + ($egoPids -join ',') + ')'); exit 0 }

$restored = 0
foreach ($w in $found) {
  if ($IME_HELPERS -contains $w.Title) { continue }
  if ([string]::IsNullOrWhiteSpace($w.Title)) { continue }
  $state = if ($w.Minimized) { 'minimized' } elseif ($w.Visible) { 'visible' } else { 'hidden' }
  Write-Output ("WINDOW pid={0} state={1} title='{2}'" -f $w.ProcId, $state, $w.Title)
  if ($w.Minimized -or -not $w.Visible) {
    [void][PkEgoWinRestore]::ShowWindow($w.Hwnd, [PkEgoWinRestore]::SW_RESTORE)
    [void][PkEgoWinRestore]::ShowWindow($w.Hwnd, [PkEgoWinRestore]::SW_SHOW)
    [void][PkEgoWinRestore]::SetForegroundWindow($w.Hwnd)
    Write-Output ("  -> RESTORED pid={0} title='{1}'" -f $w.ProcId, $w.Title)
    $restored++
  }
}

Write-Output ("SUMMARY windows={0} restored={1}" -f $found.Count, $restored)
exit 0
