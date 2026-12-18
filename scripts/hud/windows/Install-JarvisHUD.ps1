$ErrorActionPreference = "Stop"

$BaseUrl = '__JARVIS_BASE_URL__'
$ApiKey = '__JARVIS_API_KEY__'
$InstallDir = Join-Path $env:LOCALAPPDATA "JarvisHUD"
$ZipPath = Join-Path $env:TEMP "JarvisHUD-win64.zip"
$Headers = @{}
if ($ApiKey) { $Headers["Authorization"] = "Bearer $ApiKey" }

New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
Write-Host "Downloading Jarvis HUD..."
Invoke-WebRequest -UseBasicParsing -Uri "$BaseUrl/v1/hud/native/windows-app.zip" -Headers $Headers -OutFile $ZipPath
Expand-Archive -Force -Path $ZipPath -DestinationPath $InstallDir
Remove-Item $ZipPath -ErrorAction SilentlyContinue

Get-Process JarvisHUD -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -like '*\JarvisHUD.ps1*' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep -Milliseconds 300
Start-Process -FilePath (Join-Path $InstallDir "JarvisHUD.exe") -ArgumentList "--background"

$StartupDir = [Environment]::GetFolderPath("Startup")
$Shell = New-Object -ComObject WScript.Shell
$Shortcut = $Shell.CreateShortcut((Join-Path $StartupDir "Jarvis HUD.lnk"))
$Shortcut.TargetPath = Join-Path $InstallDir "JarvisHUD.exe"
$Shortcut.Arguments = "--background"
$Shortcut.WindowStyle = 7
$Shortcut.Description = "Jarvis HUD background helper"
$Shortcut.Save()

Write-Host ""
Write-Host "Jarvis HUD is installed and running in the background."
Write-Host "Reload Jarvis in the browser and click undock."
