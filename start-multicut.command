#!/bin/zsh
set -e

PROJECT_DIR="${0:A:h}"
cd "$PROJECT_DIR"

if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  echo "MultiCut 需要 Node.js 22.13 或更高版本。"
  echo "请先从 https://nodejs.org 安装 Node.js，然后再次双击这个文件。"
  echo
  read -k 1 "?按任意键关闭…"
  exit 1
fi

if [ ! -d node_modules ]; then
  echo "首次运行，正在安装 MultiCut 依赖…"
  npm install
fi

if curl -fsS --max-time 1 http://127.0.0.1:3210/api/health >/dev/null 2>&1; then
  open http://127.0.0.1:3210
  exit 0
fi

(sleep 2; open http://127.0.0.1:3210) &
exec npm start
