#!/usr/bin/env python3
# EventFlowManager v2.2.0 — Python 3 CGI, standard library only.
import hashlib
import hmac
import json
import os
import re
import secrets
import sqlite3
import sys
import tempfile
import time
from http.cookies import CookieError, SimpleCookie
from pathlib import Path
from urllib.parse import parse_qs, quote


def NOW():
    return int(time.time() * 1000)


TOKEN_RE = re.compile(r"^[a-f0-9]{24,64}$")
E = os.environ
LOCAL = (
    E.get("REMOTE_ADDR") in ("127.0.0.1", "::1")
    and re.fullmatch(r"(localhost|127\.0\.0\.1|\[::1\])(:\d+)?", E.get("HTTP_HOST", "")) is not None
)
SECURE = E.get("HTTPS", "").lower() in ("on", "1", "true")
HEAD = []
SETUP_FILE = Path(__file__).resolve().parent / "efm-setup.txt"
SETUP_SECONDS = 3600
PASSWORD_ROUNDS = 600000
LEGACY_ROUNDS = 300000


class Problem(Exception):
    def __init__(self, msg, status=400):
        self.msg, self.status = msg, status


def bad(msg, status=400):
    raise Problem(msg, status)


def assert_(c, msg, status=400):
    if not c:
        bad(msg, status)


def emit(data, status=200):
    data["apiVersion"] = "2.2.0"
    print(
        "Status: %d %s"
        % (
            status,
            {
                200: "OK",
                400: "Bad Request",
                401: "Unauthorized",
                403: "Forbidden",
                404: "Not Found",
                409: "Conflict",
                429: "Too Many Requests",
                500: "Internal Server Error",
            }.get(status, "Error"),
        )
    )
    print("Content-Type: application/json; charset=utf-8")
    print("Cache-Control: no-store, no-cache, must-revalidate")
    print("X-Content-Type-Options: nosniff")
    print("Content-Security-Policy: default-src 'none'; frame-ancestors 'none'; base-uri 'none'")
    print("Referrer-Policy: no-referrer")
    for h in HEAD:
        print(h)
    print()
    print(json.dumps(data, ensure_ascii=True, separators=(",", ":")))


def token(n=16):
    return secrets.token_hex(n)


def dig(s):
    return hashlib.sha256(s.encode()).hexdigest()


def pw_hash(p, s, rounds):
    return hashlib.pbkdf2_hmac("sha256", p.encode("utf-8"), bytes.fromhex(s), rounds).hex()


def password_ok(p, minimum=10):
    return isinstance(p, str) and minimum <= len(p) <= 128


def stored_password(p):
    salt = token()
    return "pbkdf2_sha256:%d:%s:%s" % (PASSWORD_ROUNDS, salt, pw_hash(p, salt, PASSWORD_ROUNDS))


def check_password(p, saved):
    if not password_ok(p) or not saved:
        return False
    try:
        parts = saved.split(":")
        if len(parts) == 2:  # v2.1.0 and earlier
            salt, h = parts
            rounds = LEGACY_ROUNDS
        elif len(parts) == 4 and parts[:2] == ["pbkdf2_sha256", str(PASSWORD_ROUNDS)]:
            salt, h = parts[2:]
            rounds = PASSWORD_ROUNDS
        else:
            return False
        return same(h, pw_hash(p, salt, rounds))
    except (ValueError, TypeError):
        return False


def new_password(data):
    p = data.get("newPassword")
    assert_(password_ok(p, 15), "新しいパスワードは15〜128文字です")
    assert_(same(p, data.get("confirmPassword")), "新しいパスワードが一致しません")
    return p


def same(a, b):
    return (
        isinstance(a, str)
        and isinstance(b, str)
        and hmac.compare_digest(a.encode("utf-8"), b.encode("utf-8"))
    )


def origin():
    host = E.get("HTTP_HOST", "").lower()
    assert_(host and not re.search(r"[\s/@?#]", host), "ホスト名を確認してください", 403)
    if SECURE and host.endswith(":443"):
        host = host[:-4]
    if not SECURE and host.endswith(":80"):
        host = host[:-3]
    return ("https://" if SECURE else "http://") + host


def setup_binding():
    script = E.get("SCRIPT_NAME", "")
    suffix = "cgi-bin/api.cgi"
    assert_(
        script.startswith("/") and script.endswith("/" + suffix), "設置パスを確認してください", 403
    )
    prefix = script[: -len(suffix)]
    # CGI path variables normally expose decoded URL paths as Latin-1 bytes.
    try:
        prefix = prefix.encode("latin1").decode("utf-8")
    except UnicodeError:
        pass
    return origin() + quote(prefix, safe="/-._~!$&'()*+,;=:@")


def setup_record(db):
    # A damaged database or a moved installation must not become a fresh site.
    if kv(db, "password") is not None or kv(db, "setup_complete") is not None:
        return None
    if (
        db.execute("SELECT 1 FROM events LIMIT 1").fetchone()
        or db.execute("SELECT 1 FROM cohosts LIMIT 1").fetchone()
    ):
        return None
    try:
        if (
            SETUP_FILE.is_symlink()
            or not SETUP_FILE.is_file()
            or SETUP_FILE.stat().st_size > 160
            or SETUP_FILE.stat().st_mode & 0o022
        ):
            return None
        record = SETUP_FILE.read_text(encoding="ascii").strip()
        parts = re.fullmatch(r"EFM1 ([0-9]{10}) ([0-9a-f]{64})", record)
        if not parts or not 0 < int(parts[1]) - int(time.time()) <= SETUP_SECONDS + 60:
            return None
        require_snapshot_dir()
        if any(SNAPSHOT_RE.fullmatch(path.name) for path in SNAPSHOT_DIR.iterdir()):
            return None
        return parts.groups()
    except (OSError, UnicodeError, Problem):
        return None


def consume_setup(db, key):
    record = setup_record(db)
    assert_(record, "初期登録は停止中です。設置手順と有効期限をご確認ください。", 403)
    expires, verifier = record
    assert_(
        isinstance(key, str)
        and re.fullmatch(r"[0-9a-f]{64}", key)
        and same(dig("EFM1\n" + setup_binding() + "\n" + expires + "\n" + key), verifier),
        "初期設定キーまたは設置先URLが一致しません",
        403,
    )
    # Serialize with password creation. If cleanup fails, registration stays closed.
    try:
        SETUP_FILE.unlink()
    except OSError:
        bad("初期設定ファイルを削除できません。所有者と権限を確認してください。", 500)
    setkv(db, "setup_complete", "1")


def txt(x, n=120, required=False):
    assert_(
        isinstance(x, str) and len(x) <= n and (not required or x.strip()),
        "文字数または必須項目を確認してください",
    )
    return x.strip()


def num(x, lo, hi):
    assert_(type(x) in (int, float) and x == x and lo <= x <= hi, "数値の範囲を確認してください")
    return int(x)


def idok(x):
    return isinstance(x, str) and TOKEN_RE.fullmatch(x) is not None


def cookie(val, maxage=43200):
    p = E.get("SCRIPT_NAME", "/cgi-bin/api.cgi").rsplit("/cgi-bin/", 1)[0] + "/"
    p = quote(p, safe="/-._~!$&'()*+,=:@")
    HEAD.append(
        "Set-Cookie: eventtimer_sid=%s; Path=%s; Max-Age=%s; HttpOnly; SameSite=Strict%s"
        % (val, p, maxage, "; Secure" if SECURE else "")
    )


def connect():
    root = E.get("DOCUMENT_ROOT")
    assert_(root and os.path.isabs(root), "DOCUMENT_ROOT 未設定", 500)
    realroot = Path(root).resolve()
    app = Path(__file__).resolve().parent.parent
    # Hash app path to avoid collisions; database is OUTSIDE document root.
    anchor = next(
        (p for p in [realroot] + list(realroot.parents) if p.name == "public_html"), realroot
    )
    data = anchor.parent / (".eventtimer-" + dig(str(app))[:16])
    assert_(
        realroot not in data.resolve().parents
        and data.resolve() != realroot
        and data.resolve().parent == anchor.parent,
        "非公開データ領域を作成できません",
        500,
    )
    os.umask(0o077)
    data.mkdir(mode=0o700, exist_ok=True)
    assert_(not data.is_symlink() and data.is_dir(), "データ格納先を確認してください", 500)
    assert_(
        (data.stat().st_mode & 0o077) == 0, "非公開データフォルダの権限を700にしてください", 500
    )
    assert_(
        not (data / "state.sqlite3").is_symlink(), "データベースの保存先を確認してください", 500
    )
    db = sqlite3.connect(str(data / "state.sqlite3"), timeout=6, isolation_level=None)
    assert_(
        ((data / "state.sqlite3").stat().st_mode & 0o077) == 0,
        "非公開データベースの権限を600にしてください",
        500,
    )
    db.execute("PRAGMA busy_timeout=6000")
    db.execute("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY,v TEXT NOT NULL)")
    db.execute(
        "CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY,csrf TEXT NOT NULL,expires INTEGER NOT NULL)"
    )
    db.execute(
        "CREATE TABLE IF NOT EXISTS attempts (ip TEXT PRIMARY KEY, n INTEGER NOT NULL, since INTEGER NOT NULL)"
    )
    db.execute("CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, data TEXT NOT NULL)")
    # Additive migration; apply once under the writer lock. No event/password rows rewritten.
    if kv(db, "auth_v2_migrated") is None:
        db.execute("BEGIN IMMEDIATE")
        try:
            if kv(db, "auth_v2_migrated") is None:
                db.execute(
                    "CREATE TABLE IF NOT EXISTS auth_sessions_v2 (id TEXT PRIMARY KEY,csrf TEXT NOT NULL,expires INTEGER NOT NULL,role TEXT NOT NULL,principal TEXT NOT NULL)"
                )
                db.execute(
                    "CREATE TABLE IF NOT EXISTS cohosts (id TEXT PRIMARY KEY,event_id TEXT NOT NULL,label TEXT NOT NULL,password TEXT NOT NULL,active INTEGER NOT NULL CHECK(active IN (0,1)))"
                )
                db.execute("CREATE INDEX IF NOT EXISTS cohosts_event ON cohosts(event_id)")
                db.execute("DELETE FROM sessions")
                setkv(db, "auth_v2_migrated", "1")
            db.execute("COMMIT")
        except Exception:
            db.execute("ROLLBACK")
            raise
    return db


def kv(db, k):
    v = db.execute("SELECT v FROM kv WHERE k=?", (k,)).fetchone()
    return v[0] if v else None


def setkv(db, k, v):
    db.execute("INSERT OR REPLACE INTO kv VALUES(?,?)", (k, v))


def session(db):
    try:
        c = SimpleCookie(E.get("HTTP_COOKIE", ""))
        sid = c["eventtimer_sid"].value
        if not idok(sid):
            return None
        row = db.execute(
            "SELECT id,csrf,role,principal FROM auth_sessions_v2 WHERE id=? AND expires>?",
            (dig(sid), NOW()),
        ).fetchone()
        if not row:
            return None
        if row[2] == "master" and row[3] == "master":
            return dict(id=row[0], csrf=row[1], role="master", principal="master", eventId=None)
        if row[2] == "cohost":
            a = db.execute("SELECT event_id,active FROM cohosts WHERE id=?", (row[3],)).fetchone()
            if a and a[1] and db.execute("SELECT 1 FROM events WHERE id=?", (a[0],)).fetchone():
                return dict(id=row[0], csrf=row[1], role="cohost", principal=row[3], eventId=a[0])
        return None
    except (KeyError, ValueError, CookieError):
        return None


def new_session(db, role="master", principal="master"):
    sid = token()
    csrf = token()
    db.execute("DELETE FROM auth_sessions_v2 WHERE expires<?", (NOW(),))
    db.execute(
        "INSERT INTO auth_sessions_v2 VALUES(?,?,?,?,?)",
        (dig(sid), csrf, NOW() + 43200000, role, principal),
    )
    cookie(sid)
    event_id = None
    if role == "cohost":
        event_id = db.execute("SELECT event_id FROM cohosts WHERE id=?", (principal,)).fetchone()[0]
    return dict(id=dig(sid), csrf=csrf, role=role, principal=principal, eventId=event_id)


def revoke_sessions(db, role, principal=None):
    if principal is None:
        db.execute("DELETE FROM auth_sessions_v2 WHERE role=?", (role,))
    else:
        db.execute("DELETE FROM auth_sessions_v2 WHERE role=? AND principal=?", (role, principal))
    if role == "master":
        db.execute("DELETE FROM sessions")


def cohost_info(db):
    return [
        dict(id=r[0], eventId=r[1], label=r[2], active=bool(r[3]))
        for r in db.execute("SELECT id,event_id,label,active FROM cohosts ORDER BY event_id,id")
    ]


def cohost_row(db, cid):
    assert_(
        isinstance(cid, str) and re.fullmatch(r"co-[0-9a-f]{12}", cid) is not None,
        "コホストが見つかりません",
        404,
    )
    r = db.execute(
        "SELECT id,event_id,label,password,active FROM cohosts WHERE id=?", (cid,)
    ).fetchone()
    assert_(r, "コホストが見つかりません", 404)
    return r


def master_only(sess):
    assert_(sess["role"] == "master", "マスター管理者専用の操作です", 403)


COHOST_ACTIONS = frozenset(
    (
        "logout",
        "save",
        "start",
        "pause",
        "resume",
        "adjust",
        "live_duration",
        "live_order",
        "finish",
        "finish_next",
        "skip",
        "end",
        "reset",
        "reset_current",
    )
)


def attempts(db):
    ip = dig(E.get("REMOTE_ADDR", "unknown"))
    now = NOW()
    db.execute("DELETE FROM attempts WHERE since<?", (now - 300000,))
    row = db.execute("SELECT n,since FROM attempts WHERE ip=?", (ip,)).fetchone()
    if row and now - row[1] < 300000:
        assert_(row[0] < 8, "試行回数が多すぎます。5分後に再試行してください", 429)
        db.execute("UPDATE attempts SET n=n+1 WHERE ip=?", (ip,))
    else:
        db.execute("INSERT OR REPLACE INTO attempts VALUES(?,?,?)", (ip, 1, now))
    return ip


def get_event(db, id):
    assert_(idok(id), "イベントが見つかりません", 404)
    r = db.execute("SELECT data FROM events WHERE id=?", (id,)).fetchone()
    assert_(r, "イベントが見つかりません", 404)
    return json.loads(r[0])


def all_events(db):
    return [json.loads(r[0]) for r in db.execute("SELECT data FROM events ORDER BY id")]


def write(db, e):
    db.execute(
        "INSERT OR REPLACE INTO events VALUES(?,?)",
        (e["id"], json.dumps(e, ensure_ascii=False, separators=(",", ":"))),
    )


def slot(s):
    assert_(isinstance(s, dict), "演目を確認してください")
    kind = s.get("kind")
    assert_(kind in ("music", "change", "break", "other"), "演目区分が不正です")
    i = s.get("id")
    return dict(
        id=i if idok(i) else token(12),
        kind=kind,
        title=txt(s.get("title", ""), 120, True),
        performer=txt(s.get("performer", ""), 120),
        duration=num(s.get("duration"), 1, 43200),
    )


def validate(e):
    assert_(isinstance(e, dict), "イベントを確認してください")
    ss = e.get("slots")
    assert_(isinstance(ss, list) and len(ss) <= 300, "演目数は300件以内です")
    s = [slot(i) for i in ss]
    assert_(len(set(i["id"] for i in s)) == len(s), "演目IDが重複しています")
    a = num(e.get("start"), 0, 4102444800000)
    b = num(e.get("end"), 0, 4102444800000)
    assert_(b > a and b - a <= 7 * 86400000, "終了時刻は開始後、7日以内にしてください")
    return dict(
        name=txt(e.get("name", ""), 120, True),
        start=a,
        end=b,
        slots=s,
        bell=bool(e.get("bell", False)),
    )


def fresh(data):
    e = validate(data)
    e.update(
        id=token(12), viewToken=token(24), rev=1, phase="ready", run=None, logs=[], finishedAt=None
    )
    return e


def slot_shape(slots):
    return [dict(id=s["id"], duration=s["duration"]) for s in slots]


def baseline(e):
    if "planSlots" not in e:
        e["planSlots"] = slot_shape(e["slots"])


def planned_duration(e, s):
    return next(
        (x["duration"] for x in e.get("planSlots", []) if x["id"] == s["id"]), s["duration"]
    )


def locked(e, sid):
    return (
        e["phase"] == "done"
        or any(record["id"] == sid for record in e["logs"])
        or (e["run"] and e["run"]["id"] == sid)
    )


def change_duration(e, s, seconds, now):
    seconds = num(seconds, 1, 43200)
    baseline(e)
    run = e["run"]
    if run and run["id"] == s["id"]:
        newrem = seconds * 1000 - elapsed(run, now)
        if run["since"] is None:
            run["remaining"] = newrem
        else:
            run["deadline"] = now + newrem
    s["duration"] = seconds


def pending(e):
    done = {record["id"] for record in e["logs"]}
    return [s for s in e["slots"] if s["id"] not in done]


def rem(run, now):
    return (run["deadline"] - now) if run["since"] is not None else run["remaining"]


def elapsed(run, now):
    return (
        run["elapsed"] + max(0, now - run["since"]) if run["since"] is not None else run["elapsed"]
    )


def finish_slot(e, now, skipped=False):
    run = e["run"]
    s = (
        next((s for s in e["slots"] if s["id"] == run["id"]), None)
        if run
        else next(iter(pending(e)), None)
    )
    assert_(s, "未実施の演目がありません")
    e["logs"].append(
        dict(
            id=s["id"],
            title=s["title"],
            performer=s["performer"],
            kind=s["kind"],
            planned=planned_duration(e, s),
            actual=round(elapsed(run, now) / 1000, 3) if run else 0,
            start=run["start"] if run else None,
            end=now,
            skipped=bool(skipped),
        )
    )
    e["run"] = None
    e["phase"] = "ready"


def public(e):
    # Allowlist only fields intended for the single-event participant display.
    return {
        k: e[k]
        for k in (
            "id",
            "rev",
            "name",
            "start",
            "end",
            "slots",
            "bell",
            "phase",
            "run",
            "logs",
            "finishedAt",
            "planSlots",
        )
        if k in e
    }


SNAPSHOT_DIR = Path(__file__).resolve().parent.parent / "viewer-state"
SNAPSHOT_RE = re.compile(r"^[a-f0-9]{24,64}-[a-f0-9]{48}\.json$")


def snapshot_path(e):
    name = e["id"] + "-" + e["viewToken"] + ".json"
    assert_(SNAPSHOT_RE.fullmatch(name), "閲覧用スナップショットIDが不正です", 500)
    return SNAPSHOT_DIR / name


def require_snapshot_dir():
    assert_(
        SNAPSHOT_DIR.is_dir() and not SNAPSHOT_DIR.is_symlink(),
        "viewer-stateディレクトリがありません",
        500,
    )
    root = SNAPSHOT_DIR.parent
    for name, expected in [
        (".htaccess", "6793d209b1c868efb0dfcabb55f2d5f0e2afbc7b8bf5b3c3be6b704e1edb5701"),
        ("cgi-bin/.htaccess", "feaaa3895a676387bc974d87b94df25f86689f99ffedc2498d2825bef56584fd"),
        (
            "viewer-state/.htaccess",
            "b5919a03abc6a5b6f789e844e91ab5ff782779962eff64113b7297d565bd16b7",
        ),
    ]:
        conf = root / name
        assert_(
            conf.is_file()
            and not conf.is_symlink()
            and dig(conf.read_text(encoding="utf-8").strip()) == expected,
            "アクセス制限ファイルがありません、または内容が違います",
            500,
        )


def revoke_snapshot(e):
    # Revoke the old capability while the mutation transaction is locked, before DB commit.
    assert_(not SNAPSHOT_DIR.is_symlink(), "閲覧用ディレクトリを確認してください", 500)
    path = snapshot_path(e)
    try:
        path.unlink()
    except FileNotFoundError:
        pass


def publish_snapshot(e):
    path = snapshot_path(e)
    # No write or mtime change if the revision has already been published.
    prev_mtime = None
    try:
        assert_(not path.is_symlink(), "閲覧用ファイルを確認してください", 500)
        prev_mtime = path.stat().st_mtime
        with path.open("r", encoding="utf-8") as f:
            old = json.load(f)
        if (
            isinstance(old, dict)
            and isinstance(old.get("event"), dict)
            and old["event"].get("rev") == e["rev"]
        ):
            return
    except (FileNotFoundError, ValueError):
        pass
    payload = json.dumps(dict(event=public(e)), ensure_ascii=False, separators=(",", ":")).encode(
        "utf-8"
    )
    fd, tmp = tempfile.mkstemp(prefix=".pending-", dir=str(SNAPSHOT_DIR))
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(payload)
            f.flush()
            os.fsync(f.fileno())
        os.chmod(tmp, 0o644)
        # Distinct modification time even when two revisions have equal length and are replaced
        # in the same wall-clock second (also prevents coarse-filesystem ETag collisions).
        # Viewers use HTTP Date, never this mtime, for timer synchronization.
        stamp = time.time()
        if prev_mtime is not None:
            stamp = max(stamp, int(prev_mtime) + 1)
        os.utime(tmp, (stamp, stamp))
        os.replace(tmp, str(path))  # same filesystem; clients see the old or new complete JSON
    finally:
        try:
            os.unlink(tmp)
        except FileNotFoundError:
            pass


def sync_snapshots(db):
    # Re-read committed state under the SQLite writer lock; no older revision can overwrite a newer one.
    try:
        db.execute("BEGIN IMMEDIATE")
        try:
            require_snapshot_dir()
        except Exception:
            # If the protection file is absent/damaged, remove managed public files before reporting.
            if SNAPSHOT_DIR.is_dir() and not SNAPSHOT_DIR.is_symlink():
                for path in SNAPSHOT_DIR.iterdir():
                    if SNAPSHOT_RE.fullmatch(path.name):
                        path.unlink()
            raise
        es = all_events(db)
        allowed = {snapshot_path(e).name for e in es}
        # Remove orphaned capabilities before regenerating current snapshots.
        for path in SNAPSHOT_DIR.iterdir():
            if SNAPSHOT_RE.fullmatch(path.name) and path.name not in allowed:
                path.unlink()
        failed = False
        for e in es:
            try:
                publish_snapshot(e)
            except Exception:
                failed = True
                # Never intentionally serve a known stale snapshot after a publish error.
                try:
                    revoke_snapshot(e)
                except Exception:
                    pass
        db.execute("COMMIT")
        if failed:
            return "閲覧用データの更新に失敗しました。viewer-stateの権限を確認してください。管理データは保存済みです。"
        return None
    except Exception:
        if db.in_transaction:
            db.execute("ROLLBACK")
        # No credentials or capability strings in error messages.
        return "閲覧用データの更新に失敗しました。3か所の.htaccessと書き込み権限を確認してください。管理データは保存済みです。"


def admin_response(db, sess, selected=None):
    warning = sync_snapshots(db)
    # Use one consistent authorization/data snapshot after releasing the write lock.
    db.execute("BEGIN")
    active = db.execute(
        "SELECT 1 FROM auth_sessions_v2 WHERE id=? AND role=? AND principal=? AND expires>?",
        (sess["id"], sess["role"], sess["principal"], NOW()),
    ).fetchone()
    assert_(active, "ログインしてください", 401)
    role = sess["role"]
    is_master = role == "master"
    if is_master:
        es = all_events(db)
    else:
        assert_(
            db.execute(
                "SELECT 1 FROM cohosts WHERE id=? AND active=1 AND event_id=?",
                (sess["principal"], sess["eventId"]),
            ).fetchone(),
            "ログインしてください",
            401,
        )
        # Query only the event associated with the authenticated cohost.
        r = db.execute("SELECT data FROM events WHERE id=?", (sess["eventId"],)).fetchone()
        es = [json.loads(r[0])] if r else []
    result = dict(
        auth=True,
        csrf=sess["csrf"],
        role=role,
        principalId=sess["principal"],
        events=es,
        serverNow=NOW(),
    )
    if is_master:
        result["cohosts"] = cohost_info(db)
        result["recoveryConfigured"] = kv(db, "master_recovery_hash") is not None
    if selected is not None:
        result["selected"] = selected
    if warning:
        result["snapshotError"] = warning
    db.execute("COMMIT")
    return result


def master_response(db, sess, extra=None):
    db.execute("COMMIT")
    result = admin_response(db, sess)
    if extra:
        result.update(extra)
    return result


def main(db):
    method = E.get("REQUEST_METHOD", "GET")
    query = parse_qs(E.get("QUERY_STRING", ""))

    def q(k):
        return query.get(k, [""])[0]

    if method == "GET":
        if q("view") == "1":
            e = get_event(db, q("id"))
            assert_(same(e["viewToken"], q("token")), "イベントまたは共有リンクが無効です", 404)
            return dict(event=public(e), serverNow=NOW())
        sess = session(db)
        setup = kv(db, "password") is None
        if not sess:
            enabled = setup and setup_record(db) is not None
            return dict(
                auth=False, setup=enabled, setupLocked=setup and not enabled, serverNow=NOW()
            )
        return admin_response(db, sess)
    assert_(method == "POST", "許可されていない操作です", 403)
    assert_(E.get("CONTENT_TYPE", "").split(";")[0] == "application/json", "JSONが必要です")
    assert_(
        E.get("HTTP_SEC_FETCH_SITE", "same-origin") == "same-origin",
        "同じサイトの画面から操作してください",
        403,
    )
    if "HTTP_ORIGIN" in E:
        assert_(same(origin(), E["HTTP_ORIGIN"]), "送信元を確認してください", 403)
    size = E.get("CONTENT_LENGTH", "")
    assert_(
        re.fullmatch(r"[0-9]{1,7}", size) and 0 < int(size) <= 2000000, "リクエストサイズが不正です"
    )
    try:
        raw = sys.stdin.buffer.read(int(size))
        assert_(len(raw) == int(size), "リクエストが不完全です")
        data = json.loads(raw.decode("utf-8"))
        json.dumps(data, allow_nan=False, ensure_ascii=False).encode("utf-8")
    except (ValueError, UnicodeError, RecursionError):
        bad("JSON形式が不正です")
    assert_(isinstance(data, dict), "JSONオブジェクトが必要です")
    action = data.get("action")
    now = NOW()
    assert_(isinstance(action, str), "操作が不正です")
    # serialize modifications; all password or event changes atomic
    db.execute("BEGIN IMMEDIATE")
    if action in ("setup", "login", "recover_master"):
        ip = attempts(db)
        # Persist failed attempt before validation, including recovery attempts.
        db.execute("COMMIT")
        db.execute("BEGIN IMMEDIATE")
        saved = kv(db, "password")
        p = data.get("password")
        if action == "setup":
            assert_(saved is None, "初期設定済みです", 409)
            assert_(password_ok(p, 15), "パスワードは15〜128文字です")
            assert_(same(p, data.get("confirmPassword")), "パスワードが一致しません")
            consume_setup(db, data.get("key"))
            setkv(db, "password", stored_password(p))
            sess = new_session(db)
        elif action == "recover_master":
            p = new_password(data)
            code = data.get("recoveryCode")
            recovery = kv(db, "master_recovery_hash")
            assert_(
                saved
                and recovery
                and isinstance(code, str)
                and re.fullmatch(r"[a-f0-9]{64}", code)
                and same(recovery, dig(code)),
                "復旧コードが無効です",
                401,
            )
            setkv(db, "password", stored_password(p))
            db.execute("DELETE FROM kv WHERE k='master_recovery_hash'")
            revoke_sessions(db, "master")
            # Never auto-login from a recovery response; require the new credential.
            db.execute("DELETE FROM attempts WHERE ip=?", (ip,))
            db.execute("COMMIT")
            cookie("", 0)
            return dict(auth=False, setup=False, serverNow=NOW(), recovered=True)
        else:
            cid = data.get("loginId", "")
            assert_(isinstance(cid, str), "IDまたはパスワードが違います", 401)
            if not cid:
                assert_(saved and check_password(p, saved), "IDまたはパスワードが違います", 401)
                sess = new_session(db)
            else:
                acc = db.execute(
                    "SELECT event_id,password,active FROM cohosts WHERE id=?", (cid,)
                ).fetchone()
                # Uniform error for invalid credentials, disabled/deleted accounts, or missing events.
                assert_(
                    acc
                    and check_password(p, acc[1])
                    and acc[2]
                    and db.execute("SELECT 1 FROM events WHERE id=?", (acc[0],)).fetchone(),
                    "IDまたはパスワードが違います",
                    401,
                )
                sess = new_session(db, "cohost", cid)
        db.execute("DELETE FROM attempts WHERE ip=?", (ip,))
        db.execute("COMMIT")
        return admin_response(db, sess)
    sess = session(db)
    assert_(sess, "ログインしてください", 401)
    assert_(same(sess["csrf"], E.get("HTTP_X_CSRF_TOKEN", "")), "操作認証が無効です", 403)
    if sess["role"] == "cohost":
        assert_(action in COHOST_ACTIONS, "コホストに許可されていない操作です", 403)
        if action != "logout":
            assert_(data.get("id") == sess["eventId"], "コホスト担当外のイベントです", 403)
    if action == "logout":
        db.execute("DELETE FROM auth_sessions_v2 WHERE id=?", (sess["id"],))
        cookie("", 0)
        db.execute("COMMIT")
        return dict(auth=False)
    if action in (
        "master_password_change",
        "recovery_issue",
        "cohost_create",
        "cohost_update",
        "cohost_rotate",
        "cohost_active",
        "cohost_delete",
    ):
        master_only(sess)
        if action in ("master_password_change", "recovery_issue"):
            ip = attempts(db)
            db.execute("COMMIT")
            db.execute("BEGIN IMMEDIATE")
            # Recheck session after releasing lock to persist attempts.
            sess = session(db)
            assert_(
                sess
                and sess["role"] == "master"
                and same(sess["csrf"], E.get("HTTP_X_CSRF_TOKEN", "")),
                "再ログインしてください",
                401,
            )
            assert_(
                check_password(data.get("currentPassword"), kv(db, "password")),
                "現在のパスワードが違います",
                401,
            )
            if action == "master_password_change":
                setkv(db, "password", stored_password(new_password(data)))
                # Invalidate all previous master sessions, including this one.
                revoke_sessions(db, "master")
                # Revocation of an old recovery code avoids stale backup credentials.
                db.execute("DELETE FROM kv WHERE k='master_recovery_hash'")
                db.execute("DELETE FROM attempts WHERE ip=?", (ip,))
                db.execute("COMMIT")
                cookie("", 0)
                return dict(auth=False, setup=False, serverNow=NOW(), passwordChanged=True)
            code = token(32)
            setkv(db, "master_recovery_hash", dig(code))
            db.execute("DELETE FROM attempts WHERE ip=?", (ip,))
            return master_response(db, sess, dict(recoveryCode=code))
        if action == "cohost_create":
            e = get_event(db, data.get("eventId"))
            label = txt(data.get("label", ""), 120, True)
            cid = "co-" + token(6)
            while db.execute("SELECT 1 FROM cohosts WHERE id=?", (cid,)).fetchone():
                cid = "co-" + token(6)
            pwd = secrets.token_urlsafe(24)
            db.execute(
                "INSERT INTO cohosts VALUES(?,?,?,?,1)", (cid, e["id"], label, stored_password(pwd))
            )
            return master_response(db, sess, dict(issuedCredential=dict(id=cid, password=pwd)))
        r = cohost_row(db, data.get("cohostId"))
        cid = r[0]
        if action == "cohost_update":
            label = txt(data.get("label", ""), 120, True)
            db.execute("UPDATE cohosts SET label=? WHERE id=?", (label, cid))
            return master_response(db, sess)
        if action == "cohost_rotate":
            proposed = data.get("newPassword")
            pwd = new_password(data) if proposed is not None else secrets.token_urlsafe(24)
            db.execute("UPDATE cohosts SET password=? WHERE id=?", (stored_password(pwd), cid))
            revoke_sessions(db, "cohost", cid)
            return master_response(db, sess, dict(issuedCredential=dict(id=cid, password=pwd)))
        if action == "cohost_active":
            active = data.get("active")
            assert_(type(active) is bool, "有効状態が不正です")
            db.execute("UPDATE cohosts SET active=? WHERE id=?", (int(active), cid))
            revoke_sessions(db, "cohost", cid)
            return master_response(db, sess)
        if action == "cohost_delete":
            revoke_sessions(db, "cohost", cid)
            db.execute("DELETE FROM cohosts WHERE id=?", (cid,))
            return master_response(db, sess)
    if action == "create":
        e = fresh(data.get("event"))
        write(db, e)
    elif action == "import":
        src = data.get("event")
        e = fresh(src)
        # preserve completed records on recovery; reset active timer for safety
        logs = src.get("logs", [])
        assert_(isinstance(logs, list) and len(logs) <= 300, "実績の形式が不正です")
        seen = set()
        byid = {s["id"]: s for s in e["slots"]}
        for record in logs:
            assert_(
                isinstance(record, dict)
                and idok(record.get("id"))
                and record.get("id") in byid
                and record["id"] not in seen,
                "実績IDが不正です",
            )
            s = byid[record["id"]]
            seen.add(record["id"])
            start = record.get("start")
            e["logs"].append(
                dict(
                    id=s["id"],
                    title=s["title"],
                    performer=s["performer"],
                    kind=s["kind"],
                    planned=num(record.get("planned"), 1, 43200),
                    actual=num(record.get("actual"), 0, 604800),
                    start=None if start is None else num(start, 0, 4102444800000),
                    end=num(record.get("end"), 0, 4102444800000),
                    skipped=bool(record.get("skipped")),
                )
            )
        original = src.get("planSlots")
        if original is not None:
            assert_(
                isinstance(original, list) and len(original) == len(e["slots"]),
                "予定基準の形式が不正です",
            )
            assert_(
                all(
                    isinstance(x, dict) and idok(x.get("id")) and x.get("id") in byid
                    for x in original
                ),
                "予定基準IDが不正です",
            )
            assert_(len({x["id"] for x in original}) == len(original), "予定基準IDが重複しています")
            e["planSlots"] = [
                dict(id=x["id"], duration=num(x.get("duration"), 1, 43200)) for x in original
            ]
        write(db, e)
    else:
        e = get_event(db, data.get("id"))
        assert_(
            data.get("rev") == e["rev"],
            "他の管理端末で更新されました。再読込してから操作してください",
            409,
        )
        if action == "delete":
            master_only(sess)
            # Remove accounts and invalidate their sessions with the event.
            for (cid,) in db.execute(
                "SELECT id FROM cohosts WHERE event_id=?", (e["id"],)
            ).fetchall():
                revoke_sessions(db, "cohost", cid)
            db.execute("DELETE FROM cohosts WHERE event_id=?", (e["id"],))
            revoke_snapshot(e)
            db.execute("DELETE FROM events WHERE id=?", (e["id"],))
        elif action == "clone":
            e = fresh(dict(e, name=txt(e["name"] + "（複製）", 120, True)))
            write(db, e)
        else:
            if action == "save":
                d = validate(data.get("event"))
                newids = {s["id"] for s in d["slots"]}
                keep = {record["id"] for record in e["logs"]}
                if e["run"]:
                    keep.add(e["run"]["id"])
                assert_(keep <= newids, "計測中・実績登録済みの演目は削除できません")
                if e["run"]:
                    rid = e["run"]["id"]
                    old = next(s for s in e["slots"] if s["id"] == rid)
                    new = next(s for s in d["slots"] if s["id"] == rid)
                    assert_(old == new, "計測中の演目は進行操作から時間変更してください")
                if slot_shape(d["slots"]) != slot_shape(e["slots"]):
                    e.pop("planSlots", None)
                e.update(d)
            elif action == "start":
                assert_(e["phase"] == "ready" and not e["run"], "開始可能な状態ではありません")
                s = next(iter(pending(e)), None)
                assert_(s, "未実施演目がありません")
                e["run"] = dict(
                    id=s["id"],
                    start=now,
                    since=now,
                    elapsed=0,
                    deadline=now + s["duration"] * 1000,
                    remaining=s["duration"] * 1000,
                )
                e["phase"] = "running"
            elif action == "pause":
                assert_(e["phase"] == "running", "計測中ではありません")
                run = e["run"]
                run["elapsed"] = elapsed(run, now)
                run["remaining"] = rem(run, now)
                run["since"] = None
                e["phase"] = "paused"
            elif action == "resume":
                assert_(e["phase"] == "paused", "停止中ではありません")
                run = e["run"]
                run["since"] = now
                run["deadline"] = now + run["remaining"]
                e["phase"] = "running"
            elif action == "adjust":
                assert_(e["run"] is not None, "計測中の演目がありません")
                val = num(data.get("seconds"), -3600, 3600) * 1000
                now = NOW()
                run = e["run"]
                target = next(s for s in e["slots"] if s["id"] == run["id"])
                total = round((elapsed(run, now) + rem(run, now) + val) / 1000)
                change_duration(e, target, total, now)
            elif action == "live_duration":
                sid = data.get("slotId")
                target = next((s for s in e["slots"] if s["id"] == sid), None)
                assert_(
                    target
                    and e["phase"] != "done"
                    and not any(record["id"] == sid for record in e["logs"]),
                    "終了済みまたは対象のない枠は変更できません",
                )
                now = NOW()
                if "seconds" in data:
                    total = num(data.get("seconds"), 1, 43200)
                else:
                    delta = num(data.get("delta"), -15, 15)
                    assert_(delta in (-15, 15), "調整値が不正です")
                    run = e["run"]
                    current = (
                        round((elapsed(run, now) + rem(run, now)) / 1000)
                        if run and run["id"] == sid
                        else target["duration"]
                    )
                    total = current + delta
                change_duration(e, target, total, now)
            elif action == "live_order":
                order = data.get("order")
                old = [s["id"] for s in e["slots"]]
                assert_(
                    e["phase"] != "done"
                    and isinstance(order, list)
                    and len(order) == len(old)
                    and all(isinstance(i, str) for i in order)
                    and set(order) == set(old),
                    "順序が不正です",
                )
                # Every locked slot is a fixed boundary; no editable slot may cross it.
                bounds = [-1] + [i for i, sid in enumerate(old) if locked(e, sid)] + [len(old)]
                for b in bounds[1:-1]:
                    assert_(order[b] == old[b], "進行中・終了済みの枠は移動できません")
                for a, b in zip(bounds, bounds[1:]):
                    assert_(
                        set(order[a + 1 : b]) == set(old[a + 1 : b]),
                        "進行中・終了済みの枠をまたいで移動できません",
                    )
                baseline(e)
                items = {s["id"]: s for s in e["slots"]}
                e["slots"] = [items[i] for i in order]
            elif action == "finish":
                assert_(e["run"] is not None, "計測中の演目がありません")
                finish_slot(e, now)
            elif action == "finish_next":
                # End and start are one transaction, with a revision and current-slot check.
                assert_(e["run"] is not None, "計測中の演目がありません")
                assert_(
                    data.get("runId") == e["run"]["id"],
                    "対象演目が更新されました。再確認してください",
                    409,
                )
                now = NOW()
                finish_slot(e, now)
                s = next(iter(pending(e)), None)
                if s:
                    e["run"] = dict(
                        id=s["id"],
                        start=now,
                        since=now,
                        elapsed=0,
                        deadline=now + s["duration"] * 1000,
                        remaining=s["duration"] * 1000,
                    )
                    e["phase"] = "running"
                else:
                    e["phase"] = "done"
                    e["finishedAt"] = now
            elif action == "skip":
                assert_(e["phase"] != "done", "終了済みです")
                finish_slot(e, now, True)
            elif action == "end":
                assert_(
                    e["run"] is None and not pending(e),
                    "未実施演目が残っています。終了またはスキップしてください",
                )
                e["phase"] = "done"
                e["finishedAt"] = now
            elif action == "reset_current":
                # Reset only the active timer; do not touch completed logs or schedule.
                assert_(
                    e["run"] is not None and e["phase"] in ("running", "paused"),
                    "現在進行中の枠がありません",
                )
                assert_(
                    data.get("runId") == e["run"]["id"],
                    "対象演目が更新されました。再確認してください",
                    409,
                )
                e["run"] = None
                e["phase"] = "ready"
            elif action == "reset":
                e["phase"] = "ready"
                e["run"] = None
                e["logs"] = []
                e["finishedAt"] = None
                original = e.pop("planSlots", None)
                if original:
                    items = {s["id"]: s for s in e["slots"]}
                    e["slots"] = [dict(items[x["id"]], duration=x["duration"]) for x in original]
            elif action == "rotate":
                revoke_snapshot(e)
                e["viewToken"] = token(24)
            else:
                bad("不明な操作")
            e["rev"] += 1
            write(db, e)
    db.execute("COMMIT")
    return admin_response(db, sess, e["id"])


try:
    assert_(SECURE or LOCAL, "HTTPSで開いてください", 403)
    db = connect()
    try:
        result = main(db)
    except Exception:
        if db.in_transaction:
            db.execute("ROLLBACK")
        raise
    finally:
        db.close()
    emit(result)
except Problem as ex:
    emit(dict(error=ex.msg), ex.status)
except Exception:
    print("EventFlowManager: CGI error (%s)" % type(sys.exc_info()[1]).__name__, file=sys.stderr)
    emit(dict(error="サーバー処理に失敗しました。CGI・Python・非公開保存先を確認してください"), 500)
