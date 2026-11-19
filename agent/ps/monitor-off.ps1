# 立刻熄屏（显示器进省电）。
#
# ⚠️ 这是 agent/ps/ 白名单里的脚本：`powershell -File monitor-off.ps1` 会走到这里。
# 路径由 agent/exec.js 改写，所以别人传什么路径进来都到不了他自己那份。
#
# 原理：给 HWND_BROADCAST(0xffff) 发 WM_SYSCOMMAND(0x0112) / SC_MONITORPOWER(0xF170)，
# lParam=2 表示关显示器。这是 Windows 上标准的熄屏姿势，不锁屏、不动电源计划。
# 限制：之后任何鼠标/键盘动作都会把屏幕唤醒 —— 这不是休眠。

Add-Type -Namespace Whale -Name Win -MemberDefinition @'
[DllImport("user32.dll")]
public static extern System.IntPtr SendMessage(System.IntPtr hWnd, uint Msg, System.IntPtr wParam, System.IntPtr lParam);
'@

[Whale.Win]::SendMessage([System.IntPtr](-1), 0x0112, [System.IntPtr]0xF170, [System.IntPtr]2) | Out-Null
Write-Output 'monitor off'
