@echo off
rem Double-click this to set up (or update) the Video Grabber Helper.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1"
if errorlevel 1 (
  echo.
  echo Something went wrong, see above.
) else (
  echo.
  echo Done. Reload Video Grabber on your browser's extensions page.
)
echo.
pause
