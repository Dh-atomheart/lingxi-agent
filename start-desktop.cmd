@echo off
setlocal
cd /d "%~dp0"

set "REPO_ROOT=%CD%"
set "LINGXI_HOME=%REPO_ROOT%\desktop-research\swarm\e2e\desktop-home"
set "LINGXI_REPO_ROOT=%REPO_ROOT%"
set "LINGXI_PYTHON=%REPO_ROOT%\.venv\Scripts\python.exe"
set "LINGXI_WEBVIEW_DATA_DIR=%REPO_ROOT%\desktop-research\swarm\e2e\desktop-webview"
set "EXE=%REPO_ROOT%\desktop\src-tauri\target\debug\lingxi-desktop.exe"

if not exist "%LINGXI_HOME%" mkdir "%LINGXI_HOME%"
if not exist "%LINGXI_WEBVIEW_DATA_DIR%" mkdir "%LINGXI_WEBVIEW_DATA_DIR%"

if not exist "%EXE%" (
  where cargo >nul 2>nul
  if errorlevel 1 if exist "%USERPROFILE%\.cargo\bin\cargo.exe" set "PATH=%USERPROFILE%\.cargo\bin;%PATH%"
  echo Building the desktop shell for the first time...
  cargo build --locked --manifest-path "%REPO_ROOT%\desktop\src-tauri\Cargo.toml"
  if errorlevel 1 (
    echo Build failed. Run the build from Git Bash and check the error above.
    pause
    exit /b 1
  )
)

start "" "%EXE%"
