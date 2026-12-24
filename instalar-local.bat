@echo off
setlocal EnableDelayedExpansion
cd /d "%~dp0"
title ERP - Instalar local
echo === ERP: instalacao local ===

if not exist ".env" (
  copy /y ".env.example" ".env" >nul
  if errorlevel 1 goto :fail_copy
  echo .env criado a partir de .env.example.
) else (
  echo .env ja existe, mantido sem alteracao.
)

where docker >nul 2>&1 || goto :no_docker
docker info >nul 2>&1 || goto :no_daemon
docker compose version >nul 2>&1 || goto :no_compose
where node >nul 2>&1 || goto :no_node
where npm >nul 2>&1 || goto :no_node
for /f "delims=" %%V in ('node -v') do echo Node %%V detectado.
for /f "delims=" %%V in ('docker --version') do echo %%V detectado.

call :load_env
call :derive_pg
if not defined POSTGRES_PASSWORD goto :no_pg_password
call :write_override

echo Subindo PostgreSQL e Redis (docker compose up -d)...
docker compose -f docker-compose.yml -f "%OVERRIDE%" up -d postgres redis
if errorlevel 1 goto :fail_compose

echo Aguardando o banco ficar pronto...
set /a TRIES=0
:wait_db
set "HEALTH="
for /f "delims=" %%H in ('docker inspect -f "{{.State.Health.Status}}" erp_prod_postgres 2^>nul') do set "HEALTH=%%H"
if /i "!HEALTH!"=="healthy" goto :db_ready
set /a TRIES+=1
if !TRIES! GEQ 30 goto :fail_db_timeout
timeout /t 2 /nobreak >nul
goto :wait_db
:db_ready
echo Banco pronto.

echo Instalando dependencias (npm install)...
call npm install
if errorlevel 1 goto :fail_npm

echo Compilando @erp/shared e @erp/api (necessario p/ migrations)...
call npm run build -w @erp/shared
if errorlevel 1 goto :fail_build
call npm run build -w @erp/api
if errorlevel 1 goto :fail_build

call :fix_database_url
echo Rodando migrations (npm run db:migrate -w @erp/api)...
call npm run db:migrate -w @erp/api
if errorlevel 1 goto :fail_migrate

echo.
echo Instalacao concluida. Agora de dois cliques em rodar-local.bat.
echo Primeiro acesso: crie o admin uma vez com db:seed-admin (ver README_LOCAL.md).
pause
exit /b 0

:load_env
for /f "usebackq eol=# tokens=1,* delims==" %%A in (".env") do if not "%%A"=="" set "%%A=%%B"
exit /b 0

:derive_pg
if not defined POSTGRES_USER for /f "delims=" %%P in ('powershell -NoProfile -Command "if ($env:DATABASE_URL -match '://([^:/@]+):') { $Matches[1] }"') do set "POSTGRES_USER=%%P"
if not defined POSTGRES_PASSWORD for /f "delims=" %%P in ('powershell -NoProfile -Command "if ($env:DATABASE_URL -match '://[^:/@]+:([^@]+)@') { $Matches[1] }"') do set "POSTGRES_PASSWORD=%%P"
if not defined POSTGRES_DB for /f "delims=" %%P in ('powershell -NoProfile -Command "if ($env:DATABASE_URL -match '://[^/]+/([^?]+)') { $Matches[1] }"') do set "POSTGRES_DB=%%P"
set "DB_PORT=5432"
for /f "delims=" %%P in ('powershell -NoProfile -Command "if ($env:DATABASE_URL -match '@[^:/]+:([0-9]+)/') { $Matches[1] }"') do set "DB_PORT=%%P"
exit /b 0

:write_override
set "OVERRIDE=%TEMP%\erp-local-override.yml"
> "%OVERRIDE%" echo services:
>>"%OVERRIDE%" echo   postgres:
>>"%OVERRIDE%" echo     ports:
>>"%OVERRIDE%" echo       - "%DB_PORT%:5432"
>>"%OVERRIDE%" echo   redis:
>>"%OVERRIDE%" echo     ports:
>>"%OVERRIDE%" echo       - "6379:6379"
exit /b 0

:fix_database_url
if defined DATABASE_URL set "DATABASE_URL=!DATABASE_URL:@postgres:=@localhost:!"
exit /b 0

:no_docker
echo [ERRO] Docker nao encontrado. Instale o Docker Desktop e tente de novo.
goto :fail
:no_daemon
echo [ERRO] Docker instalado, mas nao esta rodando. Abra o Docker Desktop e tente de novo.
goto :fail
:no_compose
echo [ERRO] Docker Compose nao encontrado. Atualize o Docker Desktop e tente de novo.
goto :fail
:no_node
echo [ERRO] Node.js/npm nao encontrado. Instale o Node.js 20 ou mais novo e tente de novo.
goto :fail
:no_pg_password
echo [ERRO] Nao consegui obter a senha do banco. Defina POSTGRES_PASSWORD no .env (mesma senha do DATABASE_URL).
goto :fail
:fail_copy
echo [ERRO] Nao consegui copiar .env.example para .env.
goto :fail
:fail_compose
echo [ERRO] docker compose up falhou. Veja a mensagem acima.
goto :fail
:fail_db_timeout
echo [ERRO] Banco nao ficou pronto a tempo. Veja o Docker Desktop e tente de novo.
goto :fail
:fail_npm
echo [ERRO] npm install falhou. Veja a mensagem acima.
goto :fail
:fail_build
echo [ERRO] Build falhou. Veja a mensagem acima.
goto :fail
:fail_migrate
echo [ERRO] Migrations falharam. Confira DATABASE_URL no .env e se o banco esta rodando.
goto :fail
:fail
pause
exit /b 1
