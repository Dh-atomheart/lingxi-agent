@echo off
setlocal
cd /d "%~dp0"

set "REPO_ROOT=%CD%"
set "LINGXI_REPO_ROOT=%REPO_ROOT%"
set "LINGXI_PYTHON=%REPO_ROOT%\.venv\Scripts\python.exe"
set "RELEASE_EXE=%REPO_ROOT%\desktop\src-tauri\target\release\lingxi-desktop.exe"
set "DEBUG_EXE=%REPO_ROOT%\desktop\src-tauri\target\debug\lingxi-desktop.exe"
set "STAGE_DIR=%LOCALAPPDATA%\Lingxi\bin"
set "STAGED_EXE=%STAGE_DIR%\lingxi-desktop.exe"

rem Use the same home and WebView profile as the CLI/Web dashboard. An
rem explicitly inherited LINGXI_HOME (isolated testing) is preserved; it is
rem never overwritten with a test directory. The daemon creates its home.
if defined LINGXI_WEBVIEW_DATA_DIR if not exist "%LINGXI_WEBVIEW_DATA_DIR%" mkdir "%LINGXI_WEBVIEW_DATA_DIR%"

if exist "%RELEASE_EXE%" (
  set "SOURCE_EXE=%RELEASE_EXE%"
  goto :have_exe
)
if exist "%DEBUG_EXE%" (
  set "SOURCE_EXE=%DEBUG_EXE%"
  goto :have_exe
)
if not exist "%DEBUG_EXE%" (
  where cargo >nul 2>nul
  if errorlevel 1 if exist "%USERPROFILE%\.cargo\bin\cargo.exe" set "PATH=%USERPROFILE%\.cargo\bin;%PATH%"
  echo Building the desktop shell for the first time...
  cargo build --locked --manifest-path "%REPO_ROOT%\desktop\src-tauri\Cargo.toml"
  if errorlevel 1 (
    echo Build failed. Run the build from Git Bash and check the error above.
    pause
    exit /b 1
  )
  set "SOURCE_EXE=%DEBUG_EXE%"
)

:have_exe
if not exist "%STAGE_DIR%" mkdir "%STAGE_DIR%"
copy /Y "%SOURCE_EXE%" "%STAGED_EXE%" >nul 2>nul
if errorlevel 1 (
  if exist "%STAGED_EXE%" (
    start "" "%STAGED_EXE%"
    exit /b 0
  )
  echo Could not stage the desktop executable at "%STAGED_EXE%".
  pause
  exit /b 1
)

rem Register the Start Menu shortcut carrying AppUserModelID ai.lingxi.desktop,
rem so Windows can attribute native completion Toasts to Lingxi. Best-effort:
rem a failure here must not prevent the desktop from starting.
if exist "%REPO_ROOT%\desktop\packaging\register-aumid.ps1" (
  powershell -NoProfile -ExecutionPolicy Bypass -File "%REPO_ROOT%\desktop\packaging\register-aumid.ps1" -Exe "%STAGED_EXE%" >nul 2>&1
)

start "" "%STAGED_EXE%"
