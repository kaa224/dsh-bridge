#!/usr/bin/env python3
"""Отправить задание в dsh-bridge.

    BRIDGE_TOKEN=... python3 examples/submit.py "agent-jobs:42" "Ответь одним словом: ok"
"""
import json
import os
import sys
import urllib.error
import urllib.request

URL = os.environ.get("BRIDGE_URL", "https://dsh.6863083.ru") + "/hooks/sheet"
TOKEN = os.environ.get("BRIDGE_TOKEN")
TIMEOUT = int(os.environ.get("BRIDGE_TIMEOUT", "960"))


def submit(thread_id: str, task: str, token: str = TOKEN, reset: bool = False) -> dict:
    payload = {"threadId": thread_id, "task": task, "reset": reset}
    req = urllib.request.Request(
        URL,
        data=json.dumps(payload).encode(),
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
            return json.loads(resp.read().decode())
    except urllib.error.HTTPError as err:
        # 4xx/5xx тоже отвечают JSON — читаем тело, а не только код
        return json.loads(err.read().decode())


def main() -> int:
    if not TOKEN:
        print("нужен BRIDGE_TOKEN", file=sys.stderr)
        return 2
    if len(sys.argv) < 3:
        print(__doc__, file=sys.stderr)
        return 2
    result = submit(sys.argv[1], sys.argv[2])
    if result.get("ok"):
        print(result.get("text", ""))
        return 0
    print(json.dumps(result, ensure_ascii=False, indent=2), file=sys.stderr)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
