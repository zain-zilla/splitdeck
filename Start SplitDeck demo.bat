@echo off
setlocal
cd /d "%~dp0"
set "PYTHONPATH="
if exist ".venv\Scripts\python.exe" (
  ".venv\Scripts\python.exe" -B -m demo %*
) else (
  python -B -m demo %*
)
if errorlevel 1 (
  echo Read the line above. Python also needs the packages in requirements.txt.
  pause
)
endlocal
