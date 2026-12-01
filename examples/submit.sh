#!/usr/bin/env bash
# Отправить задание в dsh-bridge и напечатать ответ агента.
#
#   BRIDGE_TOKEN=... ./examples/submit.sh "agent-jobs:42" "Сколько строк в /work/data.csv?"
#
set -euo pipefail

: "${BRIDGE_TOKEN:?нужен BRIDGE_TOKEN}"
BRIDGE_URL="${BRIDGE_URL:-https://dsh.6863083.ru}"
THREAD_ID="${1:?нужен threadId}"
TASK="${2:?нужен текст задания}"

body=$(python3 - "$THREAD_ID" "$TASK" <<'PY'
import json, sys
print(json.dumps({"threadId": sys.argv[1], "task": sys.argv[2]}))
PY
)

curl -sS --max-time 960 \
  -X POST "$BRIDGE_URL/hooks/sheet" \
  -H "Authorization: Bearer $BRIDGE_TOKEN" \
  -H 'Content-Type: application/json' \
  -d "$body" |
python3 -c '
import json, sys
r = json.load(sys.stdin)
if r.get("ok"):
    print(r.get("text", ""))
else:
    print("ОШИБКА:", json.dumps(r, ensure_ascii=False, indent=2), file=sys.stderr)
    sys.exit(1)
'
