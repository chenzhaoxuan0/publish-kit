# ego-window-restore.ps1 — 把 ego lite 的浏览器窗口从「最小化」拉回可见，并保证窗口不小于 1280×800
#
# 背景（2026-11-01 实测）：ego lite 窗口一旦最小化，填单会**集体假死** ——
#   ① 截图报 "Cannot capture a screenshot while the window is minimized."
#   ② page.fill / page.mouse.click 超时：CDP request timed out: Input.dispatchMouseEvent
#   ③ page.waitForFileChooser 永远不 fire（点击根本没生效）→ "点上传入口 3 次都没唤起文件选择器"
#   ④ 选择器型判据（知乎「发想法」/ 知乎视频上传入口）全部读不到元素
# → 根因不是平台改版，是**窗口最小化**。填单前先跑本脚本把窗口拉回来。
#
# 窗口太小（2026-12-23 加）：窗口内宽只有 780 时，页面右上的「发表视频」、弹窗底部的「确认」
#   都在视口外 —— 点击落空、弹窗关不掉、遮罩挡住「发表」（12-22 视频号实测，窗口 780×613）。
#   → 可见之后顺手量一下：小于 1280×800（按页面像素算，随系统缩放换算）就调到这个尺寸，
#     不超过屏幕工作区。编排层在填单前自动调用本脚本，所以每轮填单前都会校正。
#
# 关到托盘（2026-12-23 加）：主窗口被关掉（缩到托盘）后 vis=false、标题被清空。原来「无标题窗口
#   一律跳过」会把它漏掉，窗口一直藏着。现在无标题但「像主窗口」的（Chromium 顶层窗口类、
#   没有 owner、尺寸不小于 400×300）也认回来，照样拉回可见并校正尺寸。
#
# 输出：每个浏览器窗口一行 WINDOW pid=… state=… size=WxH class='…' title='…'，后面跟
#   -> RESTORED / -> RESIZED AxB -> CxD / -> RESIZE_FAILED；最后一行 SUMMARY。编排层只把 RESIZED 行转述出来。
#
# 用法：pwsh -File ego-window-restore.ps1
#   退出码：0 = 脚本正常执行（SUMMARY windows=N restored=M resized=K）
#           2 = 没有找到 ego 进程
#
# ⚠️ 枚举回调里**不能用 `$var += ...`**（PowerShell 委托在子作用域执行，赋值丢失）
#    → 必须用 ArrayList 的 .Add()。2026-11-01 踩过这个坑。

param()

$ErrorActionPreference = 'Stop'

Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class EgoWin2 {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] public struct MONITORINFO { public int cbSize; public RECT rcMonitor; public RECT rcWork; public uint dwFlags; }
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr p);
  [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr h);
  [DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(IntPtr h, out int pid);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr MonitorFromWindow(IntPtr h, uint flags);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern bool GetMonitorInfo(IntPtr hMon, ref MONITORINFO mi);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  public const int SW_RESTORE = 9;
  public const int SW_SHOW = 5;
  public const uint GW_OWNER = 4;
  public const uint MONITOR_DEFAULTTONEAREST = 2;
  public const uint SWP_NOZORDER = 0x0004;
  public const uint SWP_NOACTIVATE = 0x0010;
}
"@

# 窗口最小尺寸（页面像素；系统缩放 150% 时实际按 1920×1200 调）
$MIN_W = 1280
$MIN_H = 800

$egoPids = @(Get-Process -Name 'ego' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)
if (-not $egoPids) { Write-Output 'NO_EGO_PROCESS'; exit 2 }

$found = New-Object System.Collections.ArrayList

# ⚠️ IME 辅助窗口（Default IME / MSCTFIME UI / HintWnd / Chatterfly_TSF_UI）
#    挂在 ego 进程下但**不是浏览器窗口** → 一律跳过：
#    对它们调 ShowWindow 只会弄乱输入法状态，输出还全是噪音。
$IME_HELPERS = @('Default IME', 'MSCTFIME UI', 'HintWnd', 'Chatterfly_TSF_UI', 'Sogou_TSF_UI')

$cb = [EgoWin2+EnumWindowsProc]{
  param($h, $l)
  $procId = 0
  [void][EgoWin2]::GetWindowThreadProcessId($h, [ref]$procId)
  if ($egoPids -contains $procId) {
    $len = [EgoWin2]::GetWindowTextLength($h)
    $sb = New-Object System.Text.StringBuilder ($len + 2)
    if ($len -gt 0) { [void][EgoWin2]::GetWindowText($h, $sb, $sb.Capacity) }
    $cn = New-Object System.Text.StringBuilder 256
    [void][EgoWin2]::GetClassName($h, $cn, 256)
    $r0 = New-Object EgoWin2+RECT
    [void][EgoWin2]::GetWindowRect($h, [ref]$r0)
    [void]$found.Add([pscustomobject]@{
      Hwnd      = $h
      ProcId    = $procId
      Title     = $sb.ToString()
      Class     = $cn.ToString()
      HasOwner  = ([EgoWin2]::GetWindow($h, [EgoWin2]::GW_OWNER) -ne [IntPtr]::Zero)
      W         = ($r0.Right - $r0.Left)
      H         = ($r0.Bottom - $r0.Top)
      Visible   = [EgoWin2]::IsWindowVisible($h)
      Minimized = [EgoWin2]::IsIconic($h)
    })
  }
  return $true
}
[void][EgoWin2]::EnumWindows($cb, [IntPtr]::Zero)

if ($found.Count -eq 0) { Write-Output ('NO_EGO_WINDOW (ego pids=' + ($egoPids -join ',') + ')'); exit 0 }

$restored = 0
$resized = 0
foreach ($w in $found) {
  # 跳过 IME 辅助窗口与无标题窗口（它们不是浏览器窗口）
  if ($IME_HELPERS -contains $w.Title) { continue }
  #   例外：主窗口被关到托盘后标题会被清空（2026-12-23 实测：vis=false、无 owner、
  #   Chrome_WidgetWin_0、1920×1031、title=''）—— 按标题过滤会把它漏掉，窗口一直藏着，
  #   填单照样假死。所以「像主窗口」的无标题窗口也认回来：Chromium 顶层窗口类 + 没有 owner + 有尺寸。
  $mainLikeUntitled = ([string]::IsNullOrWhiteSpace($w.Title)) -and ($w.Class -like 'Chrome_WidgetWin*') -and (-not $w.HasOwner) -and ($w.W -ge 400) -and ($w.H -ge 300)
  if ([string]::IsNullOrWhiteSpace($w.Title) -and -not $mainLikeUntitled) { continue }
  $sizeNote = ' size=' + $w.W + 'x' + $w.H
  $state = if ($w.Minimized) { 'minimized' } elseif ($w.Visible) { 'visible' } else { 'hidden' }
  Write-Output ("WINDOW pid={0} state={1}{2} class='{3}' title='{4}'" -f $w.ProcId, $state, $sizeNote, $w.Class, $w.Title)
  if ($w.Minimized -or -not $w.Visible) {
    [void][EgoWin2]::ShowWindow($w.Hwnd, [EgoWin2]::SW_RESTORE)
    [void][EgoWin2]::ShowWindow($w.Hwnd, [EgoWin2]::SW_SHOW)
    [void][EgoWin2]::SetForegroundWindow($w.Hwnd)
    Write-Output ("  -> RESTORED pid={0} title='{1}'" -f $w.ProcId, $w.Title)
    $restored++
    Start-Sleep -Milliseconds 200   # 等还原动画走完再量尺寸
  }

  # ── 最小尺寸：小于 1280×800（页面像素）就调大，不超过屏幕工作区 ──
  #   只动「自己的」顶层窗口：最大化的已经是屏幕能给的极限；带 owner 的是对话框（文件选择器等），不去动它。
  if ([EgoWin2]::IsZoomed($w.Hwnd)) { continue }
  if ([EgoWin2]::GetWindow($w.Hwnd, [EgoWin2]::GW_OWNER) -ne [IntPtr]::Zero) { continue }
  $rect = New-Object EgoWin2+RECT
  if (-not [EgoWin2]::GetWindowRect($w.Hwnd, [ref]$rect)) { continue }
  # GetDpiForWindow 给的是「这个窗口坐标 space」的缩放：进程不感知 DPI 时恒为 96，感知时是显示器的真实缩放
  $dpi = [EgoWin2]::GetDpiForWindow($w.Hwnd)
  if ($dpi -le 0) { $dpi = 96 }
  $minW = [int][math]::Round($MIN_W * $dpi / 96.0)
  $minH = [int][math]::Round($MIN_H * $dpi / 96.0)
  $curW = $rect.Right - $rect.Left
  $curH = $rect.Bottom - $rect.Top

  $mi = New-Object EgoWin2+MONITORINFO
  $mi.cbSize = [System.Runtime.InteropServices.Marshal]::SizeOf($mi)
  if (-not [EgoWin2]::GetMonitorInfo([EgoWin2]::MonitorFromWindow($w.Hwnd, [EgoWin2]::MONITOR_DEFAULTTONEAREST), [ref]$mi)) { continue }
  $workW = $mi.rcWork.Right - $mi.rcWork.Left
  $workH = $mi.rcWork.Bottom - $mi.rcWork.Top
  $newW = [math]::Min($minW, $workW)
  $newH = [math]::Min($minH, $workH)
  # 已经够大了就别动。目标按工作区夹过：屏幕工作区本身比最小尺寸还小（小屏 + 高缩放）时，
  # 够到工作区就算达标 —— 否则每轮都白调一次、还报一次 RESIZED（留 2px 给边框取整）
  if ($curW -ge ($newW - 2) -and $curH -ge ($newH - 2)) { continue }
  # 位置尽量不动；放大后伸出工作区的，挪回来
  $x = [math]::Min([math]::Max($rect.Left, $mi.rcWork.Left), $mi.rcWork.Right - $newW)
  $y = [math]::Min([math]::Max($rect.Top, $mi.rcWork.Top), $mi.rcWork.Bottom - $newH)
  $flags = [uint32]([EgoWin2]::SWP_NOZORDER -bor [EgoWin2]::SWP_NOACTIVATE)
  if ([EgoWin2]::SetWindowPos($w.Hwnd, [IntPtr]::Zero, $x, $y, $newW, $newH, $flags)) {
    Write-Output ("  -> RESIZED pid={0} {1}x{2} -> {3}x{4} (dpi {5}, work {6}x{7})" -f $w.ProcId, $curW, $curH, $newW, $newH, $dpi, $workW, $workH)
    $resized++
  } else {
    Write-Output ("  -> RESIZE_FAILED pid={0} {1}x{2} (want {3}x{4})" -f $w.ProcId, $curW, $curH, $newW, $newH)
  }
}

Write-Output ("SUMMARY windows={0} restored={1} resized={2}" -f $found.Count, $restored, $resized)
exit 0
