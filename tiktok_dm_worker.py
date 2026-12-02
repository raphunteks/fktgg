#!/usr/bin/env python3
"""Official VPS Python worker for TikTok Business & Instagram 1-on-1 DM Inbox via Zernio REST API.

Reads ZERNIO_API_KEY and DISCORD_WEBHOOK_URL from .env.local (zero hardcoded secrets).
Usage:
  python3 tiktok_dm_worker.py --list [--platform tiktok|instagram]
  python3 tiktok_dm_worker.py --read <conversation_id> --account <account_id>
  python3 tiktok_dm_worker.py --reply <conversation_id> --account <account_id> --message "Halo kak!"
  python3 tiktok_dm_worker.py --watch --interval 30
"""
from __future__ import annotations

import argparse
import json
import os
import pathlib
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parent
BASE_URL = "https://zernio.com/api/v1"


def load_env_local() -> None:
    env_file = ROOT / ".env.local"
    if not env_file.exists():
        return
    for raw in env_file.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))


def zernio_request(method: str, path: str, body: dict | None = None) -> dict:
    api_key = os.environ.get("ZERNIO_API_KEY", "").strip()
    if not api_key:
        raise RuntimeError("ZERNIO_API_KEY belum diatur di .env.local")
    url = f"{BASE_URL}{path}"
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req = urllib.request.Request(
        url,
        data=data,
        method=method,
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
            "Accept": "application/json",
            "User-Agent": "FaktaGigi-DM-Worker/1.0",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=25) as resp:
            raw = resp.read().decode("utf-8")
            return json.loads(raw) if raw.strip() else {}
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", errors="replace")[:400]
        raise RuntimeError(f"Zernio HTTP {e.code}: {detail}") from e


def list_conversations(platform: str = "", limit: int = 30) -> list[dict]:
    qs = urllib.parse.urlencode({"limit": limit, "sortOrder": "desc"})
    res = zernio_request("GET", f"/inbox/conversations?{qs}")
    items = res.get("data") or res.get("conversations") or []
    if platform:
        items = [c for c in items if str(c.get("platform", "")).lower() == platform.lower()]
    return items


def read_messages(conv_id: str, account_id: str, limit: int = 25) -> list[dict]:
    qs = urllib.parse.urlencode({"accountId": account_id, "limit": limit})
    res = zernio_request("GET", f"/inbox/conversations/{urllib.parse.quote(conv_id)}/messages?{qs}")
    return res.get("messages") or res.get("data") or []


def send_reply(conv_id: str, account_id: str, message: str) -> dict:
    payload = {"accountId": account_id, "message": message.strip()}
    try:
        return zernio_request("POST", f"/inbox/conversations/{urllib.parse.quote(conv_id)}/messages", payload)
    except RuntimeError as err:
        # Retry with HUMAN_AGENT tag for Instagram human replies >24h window
        if "24" in str(err).lower() or "window" in str(err).lower():
            payload["messagingType"] = "MESSAGE_TAG"
            payload["messageTag"] = "HUMAN_AGENT"
            return zernio_request("POST", f"/inbox/conversations/{urllib.parse.quote(conv_id)}/messages", payload)
        raise


def main() -> int:
    load_env_local()
    p = argparse.ArgumentParser(description="FaktaGigi.id TikTok & IG DM Worker (Official Zernio API)")
    p.add_argument("--list", action="store_true", help="List active DM conversations")
    p.add_argument("--platform", default="", help="Filter platform: tiktok | instagram")
    p.add_argument("--read", default="", help="Conversation ID to read messages")
    p.add_argument("--reply", default="", help="Conversation ID to reply to")
    p.add_argument("--account", default="", help="Account ID (auto-detected if omitted)")
    p.add_argument("--message", default="", help="Reply message text")
    p.add_argument("--watch", action="store_true", help="Poll TikTok & IG DM inbox continuously")
    p.add_argument("--interval", type=int, default=30, help="Polling interval in seconds")
    args = p.parse_args()

    if args.list:
        convs = list_conversations(args.platform)
        for c in convs:
            who = c.get("participantUsername") or c.get("participantName") or "pengguna"
            print(
                f"[{str(c.get('platform','')).upper():9}] id={c.get('id')} acc={c.get('accountId')} "
                f"user=@{who} unread={c.get('unreadCount', 0)} last={str(c.get('lastMessage',''))[:60]!r}"
            )
        print(f"Total: {len(convs)} conversations")
        return 0

    if args.read:
        acc = args.account
        if not acc:
            hit = next((c for c in list_conversations() if c.get("id") == args.read), None)
            if not hit:
                print("ERROR: Conversation tidak ditemukan; sertakan --account", file=sys.stderr)
                return 1
            acc = str(hit.get("accountId", ""))
        msgs = read_messages(args.read, acc)
        for m in msgs:
            who = m.get("senderName") or m.get("sender", {}).get("username") or "pengguna"
            print(f"[{m.get('direction','in'):8}] @{who}: {m.get('message') or m.get('text') or '(media)'}")
        return 0

    if args.reply:
        if not args.message.strip():
            print("ERROR: --message wajib diisi", file=sys.stderr)
            return 1
        acc = args.account
        if not acc:
            hit = next((c for c in list_conversations() if c.get("id") == args.reply), None)
            if not hit:
                print("ERROR: Conversation tidak ditemukan; sertakan --account", file=sys.stderr)
                return 1
            acc = str(hit.get("accountId", ""))
        res = send_reply(args.reply, acc, args.message)
        print(json.dumps({"ok": True, "result": res}, ensure_ascii=False))
        return 0

    if args.watch:
        seen: dict[str, str] = {}
        print(f"TikTok/IG DM Worker watching every {args.interval}s…", flush=True)
        while True:
            try:
                for c in list_conversations(args.platform):
                    cid = str(c.get("id", ""))
                    stamp = str(c.get("updatedTime") or c.get("updatedAt") or "")
                    if cid in seen and seen[cid] != stamp:
                        who = c.get("participantUsername") or c.get("participantName") or "pengguna"
                        print(f"[NEW DM {str(c.get('platform','')).upper()}] @{who}: {c.get('lastMessage','')}", flush=True)
                    seen[cid] = stamp
            except Exception as exc:
                print(f"[WARN] {exc}", file=sys.stderr, flush=True)
            time.sleep(max(10, args.interval))

    p.print_help()
    return 0


if __name__ == "__main__":
    sys.exit(main())
