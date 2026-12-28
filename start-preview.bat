@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

if exist ".lite-env.bat" call ".lite-env.bat"
if defined NODE_EXE (
  if not exist "%NODE_EXE%" (
    where "%NODE_EXE%" >nul 2>nul || set "NODE_EXE=node"
  )
) else (
  set "NODE_EXE=node"
)

if not exist "dist\console\main.js" (
  echo 未找到 dist\console\main.js，请先运行 npm run build。
  pause
  exit /b 1
)

set "LITE_MCP_PORT=7678"
set "LITE_CONSOLE_PORT=17890"
set "LITE_DATA_DIR=%~dp0data-preview"

start "" /b powershell -NoProfile -Command "$u='http://127.0.0.1:%LITE_CONSOLE_PORT%/api/state'; for($i=0;$i -lt 30;$i++){ try{ $null=Invoke-RestMethod -Uri $u -TimeoutSec 1; Start-Process 'http://127.0.0.1:%LITE_CONSOLE_PORT%'; break }catch{ Start-Sleep -Milliseconds 300 } }"

echo 正在启动 Gemini Workspace Lite 预览模式（MCP 端口 %LITE_MCP_PORT%，控制台端口 %LITE_CONSOLE_PORT%）...
echo 预览数据目录：%LITE_DATA_DIR%
"%NODE_EXE%" --import ./bin/silence-sqlite-warning.js dist/console/main.js
set "EC=%ERRORLEVEL%"
if not "%EC%"=="0" (
  echo.
  echo 预览服务异常退出（退出码 %EC%）。
  pause
)
exit /b %EC%
