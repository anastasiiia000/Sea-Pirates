@echo off
chcp 65001 >nul
setlocal
title Морской бой — локальный запуск

cd /d "%~dp0frontend"
if not exist "index.html" (
  echo Не найдена папка frontend или файл index.html.
  echo Запускайте этот файл из распакованной папки проекта.
  pause
  exit /b 1
)

rem Сначала ищем обычную установку Python в профиле пользователя.
set "PYTHON_EXE="
for /d %%D in ("%LocalAppData%\Programs\Python\Python*") do (
  if exist "%%~fD\python.exe" set "PYTHON_EXE=%%~fD\python.exe"
)

rem Затем пробуем python из PATH, исключая ярлык Microsoft Store.
if not defined PYTHON_EXE (
  for /f "delims=" %%P in ('where python 2^>nul') do (
    echo %%P | findstr /i "WindowsApps" >nul
    if errorlevel 1 if not defined PYTHON_EXE set "PYTHON_EXE=%%P"
  )
)

rem Последний вариант — Python Launcher.
if not defined PYTHON_EXE (
  for /f "delims=" %%P in ('where py 2^>nul') do (
    if not defined PYTHON_EXE set "PYTHON_EXE=%%P"
  )
)

if not defined PYTHON_EXE (
  echo Не удалось найти установленный Python.
  echo Установите Python 3 и снова запустите этот файл.
  pause
  exit /b 1
)

echo Найден Python: "%PYTHON_EXE%"
echo.
echo Сайт будет открыт по адресу http://localhost:8080
echo Не закрывайте это окно, пока пользуетесь игрой.
echo Для остановки сервера нажмите Ctrl+C.
echo.

rem Не запускаем вторую копию, если порт 8080 уже занят.
netstat -ano | findstr /i LISTENING | findstr /c:":8080" >nul
if not errorlevel 1 (
  echo Порт 8080 уже занят — вероятно, старый сервер всё ещё работает.
  echo Перейдите в его окно PowerShell, нажмите Ctrl+C и запустите этот файл снова.
  pause
  exit /b 1
)

rem Открываем браузер с небольшой задержкой, чтобы сервер успел запуститься.
start "" powershell -NoProfile -WindowStyle Hidden -Command "Start-Sleep -Seconds 2; Start-Process 'http://localhost:8080'"
"%PYTHON_EXE%" -m http.server 8080

if errorlevel 1 (
  echo.
  echo Сервер остановился с ошибкой. Возможно, порт 8080 уже занят.
  echo Закройте старое окно сервера сочетанием Ctrl+C и запустите файл снова.
  pause
)
