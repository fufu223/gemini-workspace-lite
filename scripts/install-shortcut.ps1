param(
    [switch]$AutoStart,
    [switch]$RemoveAutoStart,
    [string]$ProjectDir = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
)

$ErrorActionPreference = "Stop"

$TargetBat = Join-Path $ProjectDir "start.bat"
if (-not (Test-Path -LiteralPath $TargetBat)) {
    throw "未找到启动脚本：$TargetBat"
}

$WshShell = New-Object -ComObject WScript.Shell
$DesktopDir = [Environment]::GetFolderPath("Desktop")
$DesktopShortcutPath = Join-Path $DesktopDir "Gemini Workspace Lite.lnk"

$Shortcut = $WshShell.CreateShortcut($DesktopShortcutPath)
$Shortcut.TargetPath = $TargetBat
$Shortcut.WorkingDirectory = $ProjectDir
$Shortcut.Description = "Gemini Workspace Lite - 本地多工作区 MCP 控制台"
$Shortcut.WindowStyle = 1
$Shortcut.Save()
Write-Host "已创建桌面快捷方式：$DesktopShortcutPath"

$StartupDir = [Environment]::GetFolderPath("Startup")
$StartupShortcutPath = Join-Path $StartupDir "Gemini Workspace Lite.lnk"

if ($RemoveAutoStart) {
    if (Test-Path -LiteralPath $StartupShortcutPath) {
        Remove-Item -LiteralPath $StartupShortcutPath -Force
        Write-Host "已移除开机自启快捷方式：$StartupShortcutPath"
    } else {
        Write-Host "未找到开机自启快捷方式，无需移除。"
    }
} elseif ($AutoStart) {
    $StartupShortcut = $WshShell.CreateShortcut($StartupShortcutPath)
    $StartupShortcut.TargetPath = $TargetBat
    $StartupShortcut.WorkingDirectory = $ProjectDir
    $StartupShortcut.Description = "Gemini Workspace Lite（开机自启）"
    $StartupShortcut.WindowStyle = 7
    $StartupShortcut.Save()
    Write-Host "已启用开机自启快捷方式：$StartupShortcutPath"
} else {
    Write-Host "提示：默认未启用开机自启。如需启用请添加 -AutoStart 参数，如需移除请添加 -RemoveAutoStart 参数。"
}
