@echo off
rem 双击启动 Big-Eared Hoodie 桌宠（不依赖 node 在 PATH 中）
cd /d "%~dp0"
start "" "node_modules\electron\dist\electron.exe" .
