# One-time setup for the Video Grabber extension's yt-dlp support:
#  1. installs yt-dlp, Deno (yt-dlp needs it for YouTube) and FFmpeg with winget if they're missing,
#  2. builds this helper into %LOCALAPPDATA%\Programs\Video Grabber Helper,
#  3. registers it so the extension (loaded from ..\extension) is allowed to start it.
# Run it again after moving the extension folder or changing this code. Then reload the extension.
param([string]$ExtensionDir = (Join-Path (Split-Path $PSScriptRoot -Parent) 'extension'))
$ErrorActionPreference = 'Stop'

$need = @('yt-dlp.yt-dlp', 'DenoLand.Deno', 'Gyan.FFmpeg')
if (-not (Get-Command dotnet -ErrorAction SilentlyContinue) -or -not ((dotnet --list-sdks) -match '^10\.')) { $need += 'Microsoft.DotNet.SDK.10' }
foreach ($pkg in $need) {
    $listed = winget list -e --id $pkg --accept-source-agreements 2>$null | Out-String
    if ($listed -notmatch [regex]::Escape($pkg)) {
        Write-Output "Installing $pkg..."
        winget install -e --id $pkg --accept-source-agreements --accept-package-agreements --disable-interactivity | Out-Null
    }
}

# A fresh .NET install isn't on this window's PATH yet.
if (-not (Get-Command dotnet -ErrorAction SilentlyContinue)) { $env:PATH += ";$env:ProgramFiles\dotnet" }

$dest = Join-Path $env:LOCALAPPDATA 'Programs\Video Grabber Helper'
$pub = Join-Path $PSScriptRoot 'bin\publish'
dotnet publish (Join-Path $PSScriptRoot 'VideoGrabberHelper.csproj') -c Release -o $pub --nologo -v q
if ($LASTEXITCODE -ne 0) { throw 'Build failed.' }
New-Item -ItemType Directory -Force $dest | Out-Null
# An open download tab keeps the old copy running; close it so it can be replaced.
Get-Process VideoGrabberHelper -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep -Milliseconds 300
Copy-Item (Join-Path $pub 'VideoGrabberHelper.exe') $dest -Force
& (Join-Path $dest 'VideoGrabberHelper.exe') --install $ExtensionDir
