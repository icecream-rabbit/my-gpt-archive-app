$WshShell = New-Object -ComObject WScript.Shell
$DesktopPath = [Environment]::GetFolderPath("Desktop")
$ShortcutPath = Join-Path $DesktopPath "My GPT Archive.lnk"
$ProjectDir = Split-Path -Parent $MyInvocation.MyCommand.Path

$Shortcut = $WshShell.CreateShortcut($ShortcutPath)
$Shortcut.TargetPath = Join-Path $ProjectDir "start-my-gpt-archive.bat"
$Shortcut.WorkingDirectory = $ProjectDir
$Shortcut.Description = "Launch My GPT Archive (Local SQLite Conversation Archive)"
$Shortcut.Save()

Write-Host "Desktop shortcut created at: $ShortcutPath"
