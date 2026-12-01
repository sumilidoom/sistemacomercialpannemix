@echo off
chcp 65001 >nul
cls
echo ========================================
echo   PANNEMIX - DEPLOY FIREBASE HOSTING
echo ========================================
echo.

REM Verificar se firebase CLI está instalado
where firebase >nul 2>nul
if %errorlevel% neq 0 (
    echo [ERRO] Firebase CLI não encontrado!
    echo.
    echo Instale com: npm install -g firebase-tools
    echo.
    pause
    exit /b 1
)

echo [1/4] Verificando login...
firebase login:list >nul 2>nul
if %errorlevel% neq 0 (
    echo Você não está logado. Faça login:
    firebase login
)

echo.
echo [2/4] Verificando projeto...
firebase projects:list | findstr "pannemix" >nul
if %errorlevel% neq 0 (
    echo [AVISO] Projeto pannemix-cb8a7 pode não estar configurado
    echo Verifique o arquivo .firebaserc
)

echo.
echo [3/4] Fazendo deploy...
echo.
firebase deploy --only hosting --message "Deploy manual %date% %time%"

echo.
echo ========================================
if %errorlevel% equ 0 (
    echo   [SUCESSO] Deploy concluido!
    echo   Site: https://pannemix-cb8a7.web.app
    echo   Ou: https://pannemix-cb8a7.firebaseapp.com
) else (
    echo   [ERRO] Deploy falhou!
    echo   Verifique os erros acima
)
echo ========================================
echo.
pause
