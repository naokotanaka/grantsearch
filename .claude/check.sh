#!/usr/bin/env bash
# grantsearch のターンの終わりの全体検査。E:/nagaiku/ops/hooks/project-check.sh が、
# grantsearch を触ったターンにだけ呼ぶ。失敗したら終了コード1以上（出力が Claude に渡る）。
#
# 型の検査だけ（2026-12-06 実測 2秒）。lint の設定は無い。
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1
[ -x node_modules/.bin/tsc ] || exit 0

./node_modules/.bin/tsc --noEmit
