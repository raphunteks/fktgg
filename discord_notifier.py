#!/usr/bin/env python3
"""
FaktaGigi.id Discord Realtime & Daily Digest Notifier (Zero-Dependency Python 3)
Membaca konfigurasi dari Environment Variables / .env.local (tanpa hardcode secret).

Penggunaan CLI:
    python3 discord_notifier.py --type info --title "Judul" --message "Isi pesan"
    python3 discord_notifier.py --type alert --title "Alert" --message "Ada error"
    python3 discord_notifier.py --daily-digest
"""

import argparse
import datetime
import json
import os
import sqlite3
import sys
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent
DEFAULT_DB = ROOT / "data" / "autopilot.db"

COLORS = {
    "comment": 0x38BDF8,
    "dm": 0xA855F7,
    "reply": 0x2BB89A,
    "review": 0xF59E0B,
    "alert": 0xEF4444,
    "published": 0x10B981,
    "info": 0x2BB89A,
}


def load_env_local() -> None:
    for name in (".env.local", ".env"):
        p = ROOT / name
        if not p.is_file():
            continue
        for raw in p.read_text(encoding="utf-8").splitlines():
            line = raw.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            k = k.strip()
            v = v.strip().strip('"').strip("'")
            if k and k not in os.environ:
                os.environ[k] = v


def send_discord_embed(
    title: str,
    description: str = "",
    event_type: str = "info",
    fields: list[dict] | None = None,
    url: str = "",
    footer: str = "FaktaGigi.id Autopilot 24/7 · WITA",
) -> dict:
    load_env_local()
    webhook = os.environ.get("DISCORD_WEBHOOK_URL", "").strip()
    if not webhook.startswith(("https://discord.com/api/webhooks/", "https://discordapp.com/api/webhooks/")):
        raise RuntimeError("DISCORD_WEBHOOK_URL belum diatur di .env.local / environment")

    username = os.environ.get("DISCORD_USERNAME", "FaktaGigi.id Notifier").strip()[:80]
    avatar_url = os.environ.get("DISCORD_AVATAR_URL", "").strip()

    embed: dict = {
        "title": title[:250],
        "color": COLORS.get(event_type, COLORS["info"]),
        "timestamp": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "footer": {"text": footer[:120]},
    }
    if description:
        embed["description"] = description[:1800]
    if url.startswith(("http://", "https://")):
        embed["url"] = url
    if fields:
        embed["fields"] = [
            {
                "name": str(f.get("name", ""))[:200],
                "value": str(f.get("value", ""))[:950],
                "inline": bool(f.get("inline", False)),
            }
            for f in fields[:12]
            if f.get("name") and f.get("value")
        ]

    payload: dict = {"username": username, "embeds": [embed]}
    if avatar_url.startswith("https://"):
        payload["avatar_url"] = avatar_url

    req = urllib.request.Request(
        webhook,
        data=json.dumps(payload).encode("utf-8"),
        headers={
            "Content-Type": "application/json",
            "User-Agent": "FaktaGigiNotifier/1.0",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=12) as resp:
            return {"ok": True, "status": resp.status}
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", errors="replace")[:200]
        return {"ok": False, "status": e.code, "error": f"HTTP {e.code}: {body}"}
    except Exception as e:
        return {"ok": False, "status": 0, "error": str(e)}


def send_daily_digest(db_path: Path = DEFAULT_DB) -> dict:
    load_env_local()
    if not db_path.is_file():
        return send_discord_embed(
            title="Rekap Harian Autopilot @faktagigi.id",
            description="Database SQLite belum memiliki aktivitas dalam 24 jam terakhir.",
            event_type="info",
        )

    since = (datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(hours=24)).isoformat()
    conn = sqlite3.connect(str(db_path))
    cur = conn.cursor()

    sent_24h = cur.execute("SELECT COUNT(*) FROM replies_log WHERE status='sent' AND COALESCE(sent_at,created_at)>=?", (since,)).fetchone()[0]
    xray_24h = cur.execute("SELECT COUNT(*) FROM replies_log WHERE category='rontgen' AND created_at>=?", (since,)).fetchone()[0]
    review_now = cur.execute("SELECT COUNT(*) FROM replies_log WHERE status='review'").fetchone()[0]
    err_24h = cur.execute("SELECT COUNT(*) FROM replies_log WHERE status='error' AND created_at>=?", (since,)).fetchone()[0]
    try:
        liked_24h = cur.execute("SELECT COUNT(*) FROM liked_comments WHERE status='liked' AND liked_at>=?", (since,)).fetchone()[0]
    except sqlite3.Error:
        liked_24h = 0
    total_sent = cur.execute("SELECT COUNT(*) FROM replies_log WHERE status='sent'").fetchone()[0]
    conn.close()

    return send_discord_embed(
        title="Rekap Harian 24 Jam — Autopilot @faktagigi.id",
        description="Ringkasan otomatis kinerja Autopilot komentar & interaksi IG + TikTok.",
        event_type="alert" if err_24h > 0 else "published",
        fields=[
            {"name": "Balasan AI (24 jam)", "value": f"{sent_24h} komentar", "inline": True},
            {"name": "Di-Love (24 jam)", "value": f"{liked_24h} komentar", "inline": True},
            {"name": "Foto Rontgen (24 jam)", "value": f"{xray_24h} komentar", "inline": True},
            {"name": "Antrean Review", "value": f"{review_now} menunggu", "inline": True},
            {"name": "Error (24 jam)", "value": f"{err_24h}", "inline": True},
            {"name": "Total Kumulatif AI", "value": f"{total_sent} terkirim", "inline": True},
        ],
    )


def main() -> None:
    parser = argparse.ArgumentParser(description="FaktaGigi.id Discord Notifier CLI")
    parser.add_argument("--type", default="info", choices=list(COLORS.keys()), help="Tipe embed notifikasi")
    parser.add_argument("--title", default="Notifikasi FaktaGigi.id", help="Judul embed")
    parser.add_argument("--message", default="", help="Isi pesan embed")
    parser.add_argument("--url", default="", help="URL tautan opsional")
    parser.add_argument("--daily-digest", action="store_true", help="Kirim rekap 24 jam dari SQLite")
    args = parser.parse_args()

    res = send_daily_digest() if args.daily_digest else send_discord_embed(
        title=args.title,
        description=args.message,
        event_type=args.type,
        url=args.url,
    )
    print(json.dumps(res, ensure_ascii=False))
    if not res.get("ok"):
        sys.exit(1)


if __name__ == "__main__":
    main()
