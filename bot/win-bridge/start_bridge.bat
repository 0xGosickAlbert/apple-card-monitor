@echo off
chcp 65001 >nul
title 礼品卡机器人 - Win10 PC 微信桥接

cd /d "%~dp0"
set "DEFAULT_NAS_URL=__NAS_URL__"
if "%DEFAULT_NAS_URL%"=="__NAS_URL__" set "DEFAULT_NAS_URL=http://192.168.1.100:3457"

echo ==================================================
echo   礼品卡库存机器人 · Win10 PC 微信桥接一键启动器
echo ==================================================
echo.

:: 1. 检查 Python 3
python --version >nul 2>&1
if errorlevel 1 (
    echo [错误] 未检测到 Python 3，请先在 Win10 安装 Python 3.10+ 并勾选 "Add Python to PATH"：
    echo        https://www.python.org/downloads/windows/
    echo.
    pause
    exit /b 1
)

:: 2. 首次交互生成 bridge_config.json
if exist "bridge_config.json" goto :config_done

echo [首次配置] 直接回车即可使用括号内默认值：
set "INPUT_NAS="
set /p "INPUT_NAS=请输入飞牛 NAS 机器人地址 [%DEFAULT_NAS_URL%]: "
if "%INPUT_NAS%"=="" set "INPUT_NAS=%DEFAULT_NAS_URL%"

set "INPUT_GROUP="
set /p "INPUT_GROUP=请输入要监听的微信群全称（多个用英文逗号隔开）[Card 库存管理]: "
if "%INPUT_GROUP%"=="" set "INPUT_GROUP=Card 库存管理"

set "INPUT_BOT="
set /p "INPUT_BOT=可选-机器人小号微信昵称（留空自动识别）: "

python -c "import json,sys; url=sys.argv[1].strip().rstrip('/'); gs=[x.strip() for x in sys.argv[2].replace('，',',').split(',') if x.strip()]; bn=sys.argv[3].strip(); json.dump({'nas_url':url,'listen_chats':gs,'private_chats':[],'bot_name':bn,'console_token':'','poll_interval_sec':0.8,'min_send_interval_sec':1.2}, open('bridge_config.json','w',encoding='utf-8'), ensure_ascii=False, indent=2); print('[已保存] bridge_config.json')" "%INPUT_NAS%" "%INPUT_GROUP%" "%INPUT_BOT%"
echo.

:config_done

:: 3. 从 NAS 自动同步最新 bridge.py（若同目录已有且离线则跳过）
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

:: 4. 自动检测并安装 wxauto4（适配微信4.x），失败则兜底安装 wxauto（适配微信3.9）
python -c "import wxauto4" >nul 2>&1
if not errorlevel 1 goto :deps_ok
python -c "import wxauto" >nul 2>&1
if not errorlevel 1 goto :deps_ok

echo [依赖] 正在安装微信自动化库 wxauto4（清华镜像源）...
pip install -i https://pypi.tuna.tsinghua.edu.cn/simple wxauto4
if not errorlevel 1 goto :deps_ok

echo [依赖] wxauto4 安装失败，尝试安装 wxauto（适配微信 3.9）...
pip install -i https://pypi.tuna.tsinghua.edu.cn/simple wxauto

:deps_ok
echo.
echo [启动] 正在连接已登录的 PC 微信小号（请保持 PC 微信已登录且在桌面打开）...
echo        如需修改群名或 NAS 地址，请编辑同目录下的 bridge_config.json 后重新运行。
echo.
python bridge.py
echo.
echo [提示] 桥接程序已停止。
pause
