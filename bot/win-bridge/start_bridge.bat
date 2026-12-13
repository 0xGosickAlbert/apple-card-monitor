@echo off
chcp 65001 >nul
title 礼品卡机器人 - Win10 PC 微信桥接

cd /d "%~dp0"
set "DEFAULT_NAS_URL=__NAS_URL__"
if "%DEFAULT_NAS_URL%"=="__NAS_URL__" set "DEFAULT_NAS_URL=http://192.168.31.23:3457"

echo ==================================================
echo   礼品卡库存机器人 · Win10 PC 微信桥接一键启动器
echo ==================================================
echo.

:: 1. 检查 Python 3（若未安装则自动从华为云国内镜像下载并静默安装 Python 3.12.7）
set "PY_DIR=%LOCALAPPDATA%\Programs\Python\Python312"
if exist "%PY_DIR%\python.exe" set "PATH=%PY_DIR%;%PY_DIR%\Scripts;%PATH%"

python --version >nul 2>&1
if not errorlevel 1 goto :py_ok

echo [环境] 未检测到 Python 3，正在从国内镜像自动下载 Python 3.12.7 (约 25MB)...
curl -fL --progress-bar "https://mirrors.huaweicloud.com/python/3.12.7/python-3.12.7-amd64.exe" -o "%TEMP%\py312-setup.exe"
if errorlevel 1 (
    echo [错误] 下载 Python 失败，请手动下载安装 Python 3.12 并勾选 Add Python to PATH：
    echo        https://mirrors.huaweicloud.com/python/3.12.7/python-3.12.7-amd64.exe
    pause
    exit /b 1
)

echo [环境] 正在自动静默安装 Python 3.12.7（约需 30 秒，请稍候）...
"%TEMP%\py312-setup.exe" /passive InstallAllUsers=0 PrependPath=1 Include_test=0
del /f /q "%TEMP%\py312-setup.exe" >nul 2>&1
set "PATH=%PY_DIR%;%PY_DIR%\Scripts;%PATH%"

python --version >nul 2>&1
if errorlevel 1 (
    echo [错误] Python 安装后暂未生效，请关闭此窗口后重新双击 start_bridge.bat。
    pause
    exit /b 1
)
echo [环境] Python 3.12.7 安装完成！
echo.

:py_ok
python --version

:: 2. 首次自动生成 bridge_config.json（若未存在则默认直连当前 NAS 与 Card 库存管理群）
if exist "bridge_config.json" goto :config_done

echo [配置] 首次运行，正在写入默认配置（NAS: %DEFAULT_NAS_URL%，群名: Card 库存管理）...
python -c "import json,sys; url=sys.argv[1].strip().rstrip('/'); json.dump({'nas_url':url,'listen_chats':['Card 库存管理'],'private_chats':[],'deposit_email':'','deposit_email_2':'','deposit_proxy':'','deposit_proxy_2':'','deposit_browser':'','bot_name':'','console_token':'','poll_interval_sec':0.3,'min_send_interval_sec':0.5,'bark_url':'','prevent_sleep':True}, open('bridge_config.json','w',encoding='utf-8'), ensure_ascii=False, indent=2); print('[已保存] bridge_config.json（如需改群名或充值邮箱/代理直接编辑此文件即可）')" "%DEFAULT_NAS_URL%"
echo.

:config_done

:: 3. 从 NAS 自动同步最新 bridge.py
set "NAS_URL="
for /f "usebackq delims=" %%i in (`python -c "import json; print(json.load(open('bridge_config.json',encoding='utf-8')).get('nas_url',''))"`) do set "NAS_URL=%%i"
if not "%NAS_URL%"=="" (
    echo [同步] 正在从 %NAS_URL% 获取最新 bridge.py ...
    curl -fsSL "%NAS_URL%/api/bridge/download/bridge.py" -o "bridge.py.tmp" >nul 2>&1
    if not errorlevel 1 (
        move /y "bridge.py.tmp" "bridge.py" >nul
        echo [同步] bridge.py 已更新至最新版。
    ) else (
        if exist "bridge.py.tmp" del /f /q "bridge.py.tmp" >nul 2>&1
    )
)

if not exist "bridge.py" (
    echo [错误] 找不到 bridge.py，请检查飞牛 NAS 地址是否正确：%NAS_URL%
    pause
    exit /b 1
)

:: 4. 自动检测并安装 wxauto4（适配微信 4.x），失败则兜底安装 wxauto（适配微信 3.9）
python -c "import wxauto4" >nul 2>&1
if not errorlevel 1 goto :deps_ok
python -c "import wxauto" >nul 2>&1
if not errorlevel 1 goto :deps_ok

echo [依赖] 正在安装微信自动化库 wxauto4（清华镜像源）...
python -m pip install --upgrade pip -i https://pypi.tuna.tsinghua.edu.cn/simple >nul 2>&1
python -m pip install -i https://pypi.tuna.tsinghua.edu.cn/simple wxauto4
if not errorlevel 1 goto :deps_ok

echo [依赖] wxauto4 安装失败，尝试安装 wxauto...
python -m pip install -i https://pypi.tuna.tsinghua.edu.cn/simple wxauto

:deps_ok
:: 5. 自动检测并补装 Bitrefill 充值二维码依赖（playwright / qrcode / Pillow），安装失败不阻断正常文字桥接
python -c "import playwright, qrcode; from PIL import Image" >nul 2>&1
if not errorlevel 1 goto :deposit_deps_ok

echo [依赖] 正在自动安装充值二维码依赖 (playwright / qrcode[pil])...
python -m pip install -i https://pypi.tuna.tsinghua.edu.cn/simple "playwright>=1.51,<2" "qrcode[pil]>=7.4,<9"
if errorlevel 1 (
    echo [提示] 充值依赖自动安装未完全成功，文字桥接不受影响；如需充值二维码请手动执行：
    echo        python -m pip install "playwright>=1.51,<2" "qrcode[pil]>=7.4,<9"
)

:deposit_deps_ok
echo.
echo [启动] 正在连接已登录的 PC 微信小号（请保持 PC 微信已登录且在桌面打开）...
echo        如需修改监听群名，编辑同目录 bridge_config.json 后重新双击运行。
echo.
python bridge.py
echo.
echo [提示] 桥接程序已停止。
pause
