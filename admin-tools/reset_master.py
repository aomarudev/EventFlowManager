#!/usr/bin/env python3
"""Offline/SSH owner recovery; absolutely do not expose this script via HTTP."""

import argparse
import datetime
import getpass
import hashlib
import os
import pathlib
import secrets
import sqlite3
import sys


def run(path, new_password):
    if os.environ.get("GATEWAY_INTERFACE") or os.environ.get("REQUEST_METHOD"):
        raise ValueError("Web経由では実行できません。")
    p = pathlib.Path(path)
    if not p.is_file() or p.is_symlink() or p.name != "state.sqlite3":
        raise ValueError("state.sqlite3 の実ファイルを明示してください。")
    p = p.resolve()
    if any(x.name == "public_html" for x in [p] + list(p.parents)):
        raise ValueError("公開ディレクトリ内のDBは処理しません。")
    if not 15 <= len(new_password) <= 128:
        raise ValueError("新しいパスワードは15〜128文字です。")
    os.umask(0o077)
    db = sqlite3.connect(p.as_uri() + "?mode=rw", uri=True, timeout=10, isolation_level=None)
    try:
        tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if (
            not {"kv", "sessions", "events"} <= tables
            or not db.execute("SELECT 1 FROM kv WHERE k='password'").fetchone()
        ):
            raise ValueError("既存EVENT FLOW DBの構造を確認できません。")
        stamp = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        backup = p.with_name(
            "state-before-master-reset-" + stamp + "-" + secrets.token_hex(3) + ".sqlite3"
        )
        fd = os.open(str(backup), os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        os.close(fd)
        copy = sqlite3.connect(str(backup))
        try:
            db.backup(copy)
        finally:
            copy.close()
        salt = secrets.token_hex(16)
        digest = hashlib.pbkdf2_hmac(
            "sha256", new_password.encode(), bytes.fromhex(salt), 600000
        ).hex()
        db.execute("BEGIN IMMEDIATE")
        try:
            db.execute(
                "UPDATE kv SET v=? WHERE k='password'",
                ("pbkdf2_sha256:600000:" + salt + ":" + digest,),
            )
            db.execute("DELETE FROM kv WHERE k='master_recovery_hash'")
            db.execute("DELETE FROM sessions")
            if "auth_sessions_v2" in tables:
                db.execute("DELETE FROM auth_sessions_v2 WHERE role='master'")
            db.execute("COMMIT")
        except Exception:
            db.execute("ROLLBACK")
            raise
        return backup
    finally:
        db.close()


if __name__ == "__main__":
    if (
        os.environ.get("GATEWAY_INTERFACE")
        or os.environ.get("REQUEST_METHOD")
        or not sys.stdin.isatty()
    ):
        sys.exit("対話型の端末から実行してください。")
    parser = argparse.ArgumentParser(
        description="EVENT FLOW 管理者パスワードの所有者専用ローカル復旧"
    )
    parser.add_argument("--database", required=True, help="公開外の state.sqlite3 の絶対パス")
    args = parser.parse_args()
    print(
        "サイトをメンテナンス状態にしてから実行してください。DBのバックアップを作成し、マスター認証のみを更新します。"
    )
    if input("確認のため RESET MASTER と入力: ") != "RESET MASTER":
        print("中止")
        sys.exit(1)
    p = getpass.getpass("新パスワード: ")
    confirm = getpass.getpass("新パスワード（確認）: ")
    if p != confirm:
        sys.exit("パスワードが一致しません。")
    try:
        backup = run(args.database, p)
        print("変更完了。旧マスターセッションと旧復旧コードは無効化されました。")
        print("バックアップ:", backup)
        print("新しいパスワードでログインし、復旧コードを発行してください。")
    except (ValueError, OSError, sqlite3.Error) as e:
        sys.exit("処理を中止しました: " + str(e))
