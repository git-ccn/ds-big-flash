# ===========================================================================
# 电脑操作桥 —— 供 agent/computer.js 调用，不直接给模型看
#
# 请求是一个 JSON 文件（-RequestFile），响应用一行 JSON 写到 stdout：
#   { ok: true/false, text: "...", ... }
#
# 为什么用 PowerShell：
#   · 窗口枚举 / 鼠标 / 键盘 / UI Automation 都是 Win32 API；
#   · 不引原生 Node 模块，Electron 打包不用 rebuild；
#   · 脚本是固定文件，模型只能通过 JSON 参数指定动作，不能往里塞任意脚本。
#
# 动作：list_windows / focus_window / launch_app / ui_tree / ui_click /
#       ui_set_text / type_text / press_key / click / move / scroll / drag
#
# ⚠️ 鼠标坐标是**逻辑坐标**（和 Electron screen.bounds 同一套）。
#    这个进程刻意不调用 SetProcessDPIAware：DPI 缩放下 Windows 会自动换算，
#    截图缩放后的像素按 screen_info 的 bounds 折算即可。
# ⚠️ UIA 的 BoundingRectangle 是物理像素，和这里的坐标不是一套 —— 所以
#    ui_click 优先走 InvokePattern / Selection / Toggle，不拿矩形去点。
# ===========================================================================

param(
  [Parameter(Mandatory = $true)][string]$RequestFile
)

$ErrorActionPreference = 'Stop'

# 中文窗口标题 / 输入内容必须走 UTF-8 回来；PS 5.1 默认按控制台代码页（GBK）输出。
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
try { Add-Type -AssemblyName UIAutomationClient } catch { }
try { Add-Type -AssemblyName UIAutomationTypes } catch { }

Add-Type @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public class DSInput {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr p);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr h);
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, int dx, int dy, int d, UIntPtr e);

  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }

  public class WinInfo {
    public long Handle;
    public string Title;
    public uint Pid;
    public int X, Y, W, H;
    public bool Foreground;
    public bool Minimized;
  }

  public static List<WinInfo> ListWindows() {
    var list = new List<WinInfo>();
    var fg = GetForegroundWindow();
    EnumWindows(delegate(IntPtr h, IntPtr p) {
      if (!IsWindowVisible(h)) return true;
      int len = GetWindowTextLength(h);
      if (len <= 0) return true;
      var sb = new StringBuilder(len + 2);
      GetWindowText(h, sb, sb.Capacity);
      string t = sb.ToString();
      if (string.IsNullOrWhiteSpace(t)) return true;
      RECT r;
      if (!GetWindowRect(h, out r)) return true;
      uint pid;
      GetWindowThreadProcessId(h, out pid);
      var w = new WinInfo();
      w.Handle = h.ToInt64();
      w.Title = t;
      w.Pid = pid;
      w.X = r.Left; w.Y = r.Top; w.W = r.Right - r.Left; w.H = r.Bottom - r.Top;
      w.Foreground = (h == fg);
      w.Minimized = IsIconic(h);
      list.Add(w);
      return true;
    }, IntPtr.Zero);
    return list;
  }
}
"@

function Out-Result($ok, $text, $extra) {
  $o = [ordered]@{ ok = [bool]$ok; text = [string]$text }
  if ($extra) {
    foreach ($k in $extra.Keys) { $o[$k] = $extra[$k] }
  }
  Write-Output (ConvertTo-Json -InputObject $o -Compress -Depth 10)
  exit 0
}

function Get-WindowList {
  return [DSInput]::ListWindows()
}

# 窗口标题里常混着零宽字符（Edge 的 "Microsoft​ Edge" 就有）和多余空格；
# 模型从 list_windows 抄过来的标题经常因此匹配不上。两边都先归一化再比。
function Normalize-Title($s) {
  $t = [string]$s
  $t = $t -replace '[\u200B-\u200D\uFEFF]', ''
  $t = $t -replace '\s+', ' '
  return $t.Trim()
}

function Find-Window($title, $processId) {
  $wins = Get-WindowList
  # ⚠️ 不能把参数叫 $pid：PowerShell 的 $PID 是只读自动变量，赋值会直接报错。
  if ($processId -and [int]$processId -gt 0) {
    $hit = $wins | Where-Object { $_.Pid -eq [int]$processId } | Select-Object -First 1
    if ($hit) { return $hit }
  }
  if ($title) {
    $t = Normalize-Title $title
    foreach ($w in $wins) {
      if ((Normalize-Title $w.Title) -eq $t) { return $w }
    }
    foreach ($w in $wins) {
      if ((Normalize-Title $w.Title) -like "*$t*") { return $w }
    }
  }
  return $null
}

function Focus-Window($win) {
  if (-not $win) { return $false }
  $h = [IntPtr]$win.Handle
  # ⚠️ 只在窗口**最小化**时才 SW_RESTORE。
  # 以前无条件 ShowWindow(h, 9)：对已经最大化的浏览器，SW_RESTORE 会把它
  # 还原成普通尺寸 —— 每切一次窗口，浏览器就缩小一次。这是实测出来的 bug。
  try {
    if ([DSInput]::IsIconic($h)) { [DSInput]::ShowWindow($h, 9) | Out-Null }
  } catch { }
  try { [DSInput]::SetForegroundWindow($h) | Out-Null } catch { }
  try {
    $ws = New-Object -ComObject WScript.Shell
    $ws.AppActivate([int]$win.Pid) | Out-Null
  } catch { }
  return $true
}

function Get-Root($win) {
  $h = [IntPtr]$win.Handle
  return [System.Windows.Automation.AutomationElement]::FromHandle($h)
}

# 点击之后前台变成了谁 —— 模型据此判断「我是不是点到了最小化/别的窗口」。
function Get-ForegroundTitle {
  try {
    $fg = [DSInput]::GetForegroundWindow()
    $len = [DSInput]::GetWindowTextLength($fg)
    if ($len -le 0) { return '' }
    $sb = New-Object System.Text.StringBuilder ($len + 2)
    [DSInput]::GetWindowText($fg, $sb, $sb.Capacity) | Out-Null
    return $sb.ToString()
  } catch { return '' }
}

function Save-ClipboardText($text) {
  try { Set-Clipboard -Value ([string]$text) -ErrorAction Stop }
  catch {
    try { [System.Windows.Forms.Clipboard]::SetText([string]$text) } catch { throw }
  }
}

function Send-Paste() {
  [System.Windows.Forms.SendKeys]::SendWait('^v')
}

try {
  $req = Get-Content -Raw -Encoding UTF8 -LiteralPath $RequestFile | ConvertFrom-Json
  $action = [string]$req.action

  switch ($action) {

    'list_windows' {
      $wins = @(Get-WindowList | Select-Object -First 80)
      $out = @()
      foreach ($w in $wins) {
        $out += [ordered]@{
          title = [string]$w.Title
          pid = [int]$w.Pid
          x = [int]$w.X; y = [int]$w.Y; w = [int]$w.W; h = [int]$w.H
          foreground = [bool]$w.Foreground
          minimized = [bool]$w.Minimized
        }
      }
      Out-Result $true ("找到 " + $out.Count + " 个可见窗口") @{ windows = $out }
    }

    'focus_window' {
      $win = Find-Window $req.window $req.pid
      if (-not $win) { Out-Result $false "没有找到这个窗口：$($req.window) / pid=$($req.pid)。先用 list_windows 看看现在有哪些窗口。" }
      Focus-Window $win | Out-Null
      Out-Result $true ("已切到窗口：" + $win.Title + "（如果它原来是最小化的，已自动还原）") @{ title = [string]$win.Title; pid = [int]$win.Pid }
    }

    'launch_app' {
      $name = [string]$req.name
      $path = [string]$req.path
      if ($path) {
        if (-not (Test-Path -LiteralPath $path)) { Out-Result $false "这个路径不存在：$path" }
        Start-Process -FilePath $path
        Out-Result $true ("已启动：" + $path)
      }
      if (-not $name) { Out-Result $false "得给一个软件名或路径。" }

      $dirs = @(
        (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'),
        (Join-Path $env:ProgramData 'Microsoft\Windows\Start Menu\Programs')
      )
      $hits = @()
      foreach ($d in $dirs) {
        if (Test-Path -LiteralPath $d) {
          $hits += @(Get-ChildItem -LiteralPath $d -Filter *.lnk -Recurse -ErrorAction SilentlyContinue |
            Where-Object { $_.BaseName -like "*$name*" })
        }
      }
      if ($hits.Count -gt 0) {
        $exact = @($hits | Where-Object { $_.BaseName -eq $name })
        if ($exact.Count -ge 1) {
          $pick = $exact[0]
        } elseif ($hits.Count -eq 1) {
          $pick = $hits[0]
        } else {
          $names = @($hits | Select-Object -First 12 | ForEach-Object { $_.BaseName })
          Out-Result $false ("找到多个可能的软件：" + ($names -join '、') + "。把名字写得更具体一点。") @{ candidates = $names }
        }
        Start-Process -FilePath $pick.FullName
        Out-Result $true ("已启动：" + $pick.BaseName) @{ path = [string]$pick.FullName }
      }

      $cmd = Get-Command $name -ErrorAction SilentlyContinue
      if ($cmd) {
        Start-Process -FilePath $cmd.Source
        Out-Result $true ("已启动：" + $name)
      }
      Out-Result $false ("没找到「" + $name + "」。可以给我完整路径，或者先看看开始菜单里叫什么。")
    }

    'ui_tree' {
      $win = Find-Window $req.window $req.pid
      if (-not $win) { Out-Result $false "没有找到这个窗口：$($req.window)。先用 list_windows 看看。" }
      Focus-Window $win | Out-Null
      try { $root = Get-Root $win } catch { Out-Result $false ("这个窗口拿不到 UI Automation 树：" + $_.Exception.Message) }
      try {
        $nodes = $root.FindAll(
          [System.Windows.Automation.TreeScope]::Descendants,
          [System.Windows.Automation.Condition]::TrueCondition
        )
      } catch {
        Out-Result $false ("遍历控件失败：" + $_.Exception.Message)
      }
      $query = [string]$req.query
      $max = 200
      if ($req.max) { $max = [Math]::Max(20, [Math]::Min([int]$req.max, 400)) }
      $out = @()
      $truncated = $false
      for ($i = 0; $i -lt $nodes.Count; $i++) {
        if ($out.Count -ge $max) { $truncated = $true; break }
        try {
          $e = $nodes.Item($i)
          $c = $e.Current
          if ($c.IsOffscreen) { continue }
          $type = $c.ControlType.ProgrammaticName -replace '^ControlType\.', ''
          $nm = [string]$c.Name
          $id = [string]$c.AutomationId
          if (-not $nm -and -not $id) { continue }
          if ($query) {
            $hay = ($nm + ' ' + $id + ' ' + $type)
            if ($hay.IndexOf($query, [System.StringComparison]::OrdinalIgnoreCase) -lt 0) { continue }
          }
          $rect = $null
          try {
            $br = $c.BoundingRectangle
            if ($br.Width -gt 0 -and $br.Height -gt 0) {
              $rect = [ordered]@{ x = [int]$br.X; y = [int]$br.Y; w = [int]$br.Width; h = [int]$br.Height }
            }
          } catch { }
          $item = [ordered]@{
            name = $nm
            type = $type
            id = $id
            enabled = [bool]$c.IsEnabled
          }
          if ($rect) { $item.rect = $rect }
          $out += $item
        } catch { }
      }
      Out-Result $true ("窗口「" + $win.Title + "」里找到 " + $out.Count + " 个控件" + $(if ($truncated) { "（已截断）" } else { "" })) @{
        title = [string]$win.Title
        controls = $out
        truncated = [bool]$truncated
      }
    }

    'ui_click' {
      $win = Find-Window $req.window $req.pid
      if (-not $win) { Out-Result $false "没有找到这个窗口：$($req.window)。先用 list_windows 看看。" }
      Focus-Window $win | Out-Null
      $name = [string]$req.name
      $id = [string]$req.id
      if (-not $name -and -not $id) { Out-Result $false "ui_click 需要 name 或 id。先用 ui_tree 看看控件叫什么。" }
      try { $root = Get-Root $win } catch { Out-Result $false ("拿不到 UI Automation 树：" + $_.Exception.Message) }
      try {
        $nodes = $root.FindAll(
          [System.Windows.Automation.TreeScope]::Descendants,
          [System.Windows.Automation.Condition]::TrueCondition
        )
      } catch { Out-Result $false ("遍历控件失败：" + $_.Exception.Message) }

      $hits = @()
      for ($i = 0; $i -lt $nodes.Count; $i++) {
        try {
          $e = $nodes.Item($i)
          $c = $e.Current
          $nm = [string]$c.Name
          $aid = [string]$c.AutomationId
          $okName = $false
          if ($name) {
            if ($nm -eq $name) { $okName = $true }
            elseif ($nm -like "*$name*") { $okName = $true }
          }
          $okId = ($id -and $aid -eq $id)
          if ($okName -or $okId) {
            $hits += [pscustomobject]@{ El = $e; Name = $nm; Id = $aid; Exact = ($nm -eq $name -or $aid -eq $id) }
          }
        } catch { }
      }
      if ($hits.Count -eq 0) {
        Out-Result $false ("没找到「" + $name + "」这个控件。先用 ui_tree 看看它实际叫什么，或者用 screenshot + click 坐标。")
      }
      $exactHits = @($hits | Where-Object { $_.Exact })
      if ($exactHits.Count -eq 1) { $target = $exactHits[0] }
      elseif ($hits.Count -eq 1) { $target = $hits[0] }
      else {
        $names = @($hits | Select-Object -First 8 | ForEach-Object { $_.Name + '/' + $_.Id })
        Out-Result $false ("有多个控件都叫「" + $name + "」：" + ($names -join '、') + "。用 id 指定，或者用 ui_tree 看更精确的名字。") @{ candidates = $names }
      }

      $el = $target.El
      $done = $false
      $how = '程序化 Invoke/Select'
      try {
        $p = $el.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
        $p.Invoke()
        $done = $true
      } catch { }
      if (-not $done) {
        try {
          $p = $el.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern)
          $p.Select()
          $done = $true
        } catch { }
      }
      if (-not $done) {
        try {
          $p = $el.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern)
          $p.Toggle()
          $done = $true
        } catch { }
      }
      if (-not $done) {
        try {
          $p = $el.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern)
          $p.Expand()
          $done = $true
        } catch { }
      }
      # 程序化 Invoke / Select / Toggle / Expand 都不支持时，退到**控件中心**。
      # 这仍然比让模型在截图上猜坐标准得多：矩形是 UIA 给的，误差是 0 像素。
      # UIA 的 BoundingRectangle 是物理像素；本进程是 DPI-unaware（鼠标用逻辑坐标），
      # 所以按窗口 DPI 折算。100% 缩放下 scale=1，和实测一致。
      if (-not $done) {
        try {
          $r = $el.Current.BoundingRectangle
          if ($r.Width -gt 0 -and $r.Height -gt 0) {
            $dpi = 96
            try { $dpi = [DSInput]::GetDpiForWindow($h); if ($dpi -le 0) { $dpi = 96 } } catch { }
            $scale = $dpi / 96.0
            if ($scale -le 0) { $scale = 1.0 }
            $cx = [int](($r.X + $r.Width / 2.0) / $scale)
            $cy = [int](($r.Y + $r.Height / 2.0) / $scale)
            [DSInput]::SetCursorPos($cx, $cy) | Out-Null
            Start-Sleep -Milliseconds 40
            [DSInput]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
            [DSInput]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
            $done = $true
            $how = '控件中心坐标 (' + $cx + ',' + $cy + ')'
          }
        } catch { }
      }
      if (-not $done) {
        Out-Result $false ("「" + $target.Name + "」不支持程序化点击，也拿不到它的位置。用 screenshot + click_image。")
      }
      Start-Sleep -Milliseconds 120
      $fgTitle = Get-ForegroundTitle
      Out-Result $true ("已点击控件：「" + $target.Name + "」（" + $how + "）。当前前台：" + $fgTitle) @{
        name = [string]$target.Name
        id = [string]$target.Id
        foreground = $fgTitle
      }
    }

    'ui_set_text' {
      $win = Find-Window $req.window $req.pid
      if (-not $win) { Out-Result $false "没有找到这个窗口：$($req.window)。先用 list_windows 看看。" }
      Focus-Window $win | Out-Null
      $name = [string]$req.name
      $id = [string]$req.id
      $text = [string]$req.text
      if (-not $name -and -not $id) { Out-Result $false "ui_set_text 需要 name 或 id。" }
      try { $root = Get-Root $win } catch { Out-Result $false ("拿不到 UI Automation 树：" + $_.Exception.Message) }
      try {
        $nodes = $root.FindAll(
          [System.Windows.Automation.TreeScope]::Descendants,
          [System.Windows.Automation.Condition]::TrueCondition
        )
      } catch { Out-Result $false ("遍历控件失败：" + $_.Exception.Message) }

      $hits = @()
      for ($i = 0; $i -lt $nodes.Count; $i++) {
        try {
          $e = $nodes.Item($i)
          $c = $e.Current
          $nm = [string]$c.Name
          $aid = [string]$c.AutomationId
          if (($name -and ($nm -eq $name -or $nm -like "*$name*")) -or ($id -and $aid -eq $id)) {
            $hits += [pscustomobject]@{ El = $e; Name = $nm; Id = $aid }
          }
        } catch { }
      }
      if ($hits.Count -eq 0) { Out-Result $false ("没找到「" + $name + "」这个输入控件。先用 ui_tree 看看。") }
      if ($hits.Count -gt 1) {
        $names = @($hits | Select-Object -First 8 | ForEach-Object { $_.Name + '/' + $_.Id })
        Out-Result $false ("有多个控件匹配：" + ($names -join '、') + "。用 id 指定。") @{ candidates = $names }
      }
      try {
        $p = $hits[0].El.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
        $p.SetValue($text)
        Out-Result $true ("已填入 " + $text.Length + " 个字") @{ name = [string]$hits[0].Name }
      } catch {
        Out-Result $false ("这个控件不支持直接填值。先用 ui_click / click 聚焦，再用 type_text。")
      }
    }

    'type_text' {
      $text = [string]$req.text
      if (-not $text) { Out-Result $false "要输入的文字是空的。" }
      # 记一下原来的剪贴板文本，贴完尽量还回去（图片剪贴板拿不到文本，就只好留着新文字）
      $old = $null
      try { $old = Get-Clipboard -Raw -ErrorAction Stop } catch { }
      Save-ClipboardText $text
      Start-Sleep -Milliseconds 80
      try { Send-Paste } catch { Out-Result $false ("粘贴失败：" + $_.Exception.Message) }
      Start-Sleep -Milliseconds 250
      if ($null -ne $old -and ([string]$old).Length -gt 0) {
        try { Set-Clipboard -Value ([string]$old) -ErrorAction Stop } catch { }
      }
      Out-Result $true ("已通过剪贴板输入 " + $text.Length + " 个字") @{ chars = [int]$text.Length }
    }

    'press_key' {
      $keys = [string]$req.keys
      if (-not $keys) { Out-Result $false "要按的键是空的。" }
      $named = @{
        'enter' = '{ENTER}'; 'tab' = '{TAB}'; 'esc' = '{ESC}'; 'escape' = '{ESC}';
        'space' = ' '; 'backspace' = '{BACKSPACE}'; 'delete' = '{DELETE}';
        'up' = '{UP}'; 'down' = '{DOWN}'; 'left' = '{LEFT}'; 'right' = '{RIGHT}';
        'home' = '{HOME}'; 'end' = '{END}'; 'pageup' = '{PGUP}'; 'pagedown' = '{PGDN}';
        'f1' = '{F1}'; 'f2' = '{F2}'; 'f3' = '{F3}'; 'f4' = '{F4}'; 'f5' = '{F5}';
        'f6' = '{F6}'; 'f7' = '{F7}'; 'f8' = '{F8}'; 'f9' = '{F9}'; 'f10' = '{F10}';
        'f11' = '{F11}'; 'f12' = '{F12}'
      }
      $parts = @($keys -split '\+')
      if ($parts.Count -le 1) {
        $low = $keys.ToLower()
        if ($named.ContainsKey($low)) { $send = $named[$low] } else { $send = $keys }
      } else {
        $mods = ''
        for ($i = 0; $i -lt $parts.Count - 1; $i++) {
          $m = $parts[$i].ToLower()
          if ($m -eq 'ctrl' -or $m -eq 'control') { $mods += '^' }
          elseif ($m -eq 'alt') { $mods += '%' }
          elseif ($m -eq 'shift') { $mods += '+' }
        }
        $last = $parts[$parts.Count - 1]
        $low = $last.ToLower()
        if ($named.ContainsKey($low)) { $send = $mods + $named[$low] } else { $send = $mods + $last }
      }
      try { [System.Windows.Forms.SendKeys]::SendWait($send) } catch { Out-Result $false ("按键失败：" + $_.Exception.Message) }
      Start-Sleep -Milliseconds 60
      Out-Result $true ("已按键：" + $keys)
    }

    'click' {
      $x = [int]$req.x; $y = [int]$req.y
      $button = [string]$req.button
      $count = [int]$req.count
      if ($count -lt 1) { $count = 1 }
      if ($count -gt 3) { $count = 3 }
      [DSInput]::SetCursorPos($x, $y) | Out-Null
      Start-Sleep -Milliseconds 40
      $down = 0x0002; $up = 0x0004
      if ($button -eq 'right') { $down = 0x0008; $up = 0x0010 }
      elseif ($button -eq 'middle') { $down = 0x0020; $up = 0x0040 }
      for ($i = 0; $i -lt $count; $i++) {
        [DSInput]::mouse_event($down, 0, 0, 0, [UIntPtr]::Zero)
        [DSInput]::mouse_event($up, 0, 0, 0, [UIntPtr]::Zero)
        Start-Sleep -Milliseconds 90
      }
      Start-Sleep -Milliseconds 120
      $fgTitle = Get-ForegroundTitle
      Out-Result $true ("已点击 ($x, $y)" + $(if ($count -gt 1) { " x$count" } else { "" }) + "。当前前台：" + $fgTitle) @{
        foreground = $fgTitle
      }
    }

    'move' {
      $x = [int]$req.x; $y = [int]$req.y
      [DSInput]::SetCursorPos($x, $y) | Out-Null
      Out-Result $true ("鼠标移到 ($x, $y)")
    }

    'scroll' {
      $x = [int]$req.x; $y = [int]$req.y
      $delta = [int]$req.delta
      if ($delta -eq 0) { $delta = 3 }
      [DSInput]::SetCursorPos($x, $y) | Out-Null
      Start-Sleep -Milliseconds 40
      [DSInput]::mouse_event(0x0800, 0, 0, ($delta * 120), [UIntPtr]::Zero)
      Out-Result $true ("已滚动 " + $delta + " 格")
    }

    'drag' {
      $x1 = [int]$req.x; $y1 = [int]$req.y
      $x2 = [int]$req.x2; $y2 = [int]$req.y2
      [DSInput]::SetCursorPos($x1, $y1) | Out-Null
      Start-Sleep -Milliseconds 50
      [DSInput]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
      Start-Sleep -Milliseconds 40
      for ($i = 1; $i -le 12; $i++) {
        $nx = [int]($x1 + (($x2 - $x1) * $i / 12.0))
        $ny = [int]($y1 + (($y2 - $y1) * $i / 12.0))
        [DSInput]::SetCursorPos($nx, $ny) | Out-Null
        Start-Sleep -Milliseconds 18
      }
      [DSInput]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
      Out-Result $true ("已从 ($x1,$y1) 拖到 ($x2,$y2)")
    }

    default {
      Out-Result $false ("不认识的电脑操作：" + $action)
    }
  }
} catch {
  Out-Result $false ("电脑操作出错：" + $_.Exception.Message)
}
