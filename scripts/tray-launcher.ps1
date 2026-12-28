param(
    [int]$ConsolePort = 17890
)

$ErrorActionPreference = "Stop"

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$BaseUrl = "http://127.0.0.1:$ConsolePort"
$ExitAllUrl = "$BaseUrl/api/exit-all"

$NotifyIcon = New-Object System.Windows.Forms.NotifyIcon
$NotifyIcon.Icon = [System.Drawing.SystemIcons]::Application
$NotifyIcon.Text = "Gemini Workspace Lite ($ConsolePort)"
$NotifyIcon.Visible = $true

$ContextMenu = New-Object System.Windows.Forms.ContextMenuStrip

$OpenItem = $ContextMenu.Items.Add("打开控制台")
$OpenItem.Add_Click({
    Start-Process $BaseUrl | Out-Null
})

$ContextMenu.Items.Add("-") | Out-Null

$ExitAllItem = $ContextMenu.Items.Add("全部停止并退出")
$ExitAllItem.Add_Click({
    try {
        Invoke-RestMethod -Method Post -Uri $ExitAllUrl -TimeoutSec 5 | Out-Null
    } catch {
        [System.Windows.Forms.MessageBox]::Show(
            "无法连接到控制台服务 ($ExitAllUrl)。可能服务尚未启动或已退出。",
            "Gemini Workspace Lite",
            [System.Windows.Forms.MessageBoxButtons]::OK,
            [System.Windows.Forms.MessageBoxIcon]::Warning
        ) | Out-Null
    } finally {
        $NotifyIcon.Visible = $false
        $NotifyIcon.Dispose()
        [System.Windows.Forms.Application]::Exit()
    }
})

$CloseTrayItem = $ContextMenu.Items.Add("关闭托盘")
$CloseTrayItem.Add_Click({
    $NotifyIcon.Visible = $false
    $NotifyIcon.Dispose()
    [System.Windows.Forms.Application]::Exit()
})

$NotifyIcon.ContextMenuStrip = $ContextMenu

$NotifyIcon.Add_DoubleClick({
    Start-Process $BaseUrl | Out-Null
})

[System.Windows.Forms.Application]::Run()
