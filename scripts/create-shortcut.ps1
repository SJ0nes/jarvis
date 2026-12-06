# Adds "Jarvis" to the Start menu, pointing at this folder's latest build (run `npm run build` after changes).
# Copied from an earlier app's script. Remove it by deleting the shortcut from the Start menu folder.
$repo = Split-Path -Parent $PSScriptRoot
$lnk = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Jarvis.lnk'
$s = (New-Object -ComObject WScript.Shell).CreateShortcut($lnk)
$s.TargetPath = Join-Path $repo 'node_modules\electron\dist\electron.exe'
$s.Arguments = "`"$repo`""
$s.WorkingDirectory = $repo
$icon = Join-Path $repo 'build\icon.ico'
if (Test-Path $icon) { $s.IconLocation = "$icon,0" }
$s.Description = 'Jarvis: director for your Claude Code projects'
$s.Save()
Write-Output "Start menu shortcut created: $lnk"
