'use strict';
const $ = (s, el = document) => el.querySelector(s),
  $$ = (s, el = document) => Array.from(el.querySelectorAll(s));
const V = document.body.dataset.view === '1';
// The browser resolves new viewer credentials locally. Old QR codes still open.
const fragment = new URLSearchParams((location.hash || '').slice(1));
const query =
  V && fragment.has('id') && fragment.has('token') ? fragment : new URLSearchParams(location.search);
if (V) {
  if (query !== fragment && query.has('id') && query.has('token')) {
    const clean = new URL(location.href);
    clean.hash = new URLSearchParams({
      id: query.get('id'),
      token: query.get('token'),
      ...(query.get('stage') === '1' ? { stage: '1' } : {}),
    });
    clean.search = '';
    history.replaceState(null, '', clean);
  }
  window.addEventListener('hashchange', () => location.reload());
}
let retryAt = 0,
  serverConfirmed = false,
  drag = null,
  validationShown = false,
  mutationSerial = 0,
  finishGuardUntil = 0;
let stage = query.get('stage') === '1',
  events = [],
  current = null,
  csrf = '',
  online = false,
  offset = 0,
  editing = null,
  autoPoll = null,
  busy = false,
  lastAudio = '',
  signed = false,
  setup = false,
  setupLocked = false,
  selectedSlot = '';
let role = '',
  principal = '',
  cohosts = [],
  recoveryConfigured = false;
const temporaryStore = new Map(),
  completedViews = new Map();
let viewETag = '',
  viewCache = null,
  viewPolling = false,
  viewFailures = 0,
  snapshotProblem = '';
const API = 'cgi-bin/api.cgi',
  CACHE = 'eventflow.cache.v1',
  DRAFT = 'eventflow.drafts.v2:' + new URL('.', location.href).pathname,
  SELECT = 'eventflow.sel.v2:' + new URL('.', location.href).pathname;
const phaseLabel = { ready: '待機中', running: '演奏・進行中', paused: '一時停止', done: 'イベント終了' };
const label = { music: '演奏', change: '転換', break: '休憩', other: 'その他' };
const colorKind = (k) => (Object.prototype.hasOwnProperty.call(label, k) ? k : 'other');
const esc = (v) =>
  String(v ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
const now = () => Date.now() + offset,
  uid = () =>
    Array.from(crypto.getRandomValues(new Uint8Array(12)), (n) => n.toString(16).padStart(2, '0')).join('');
const ntime = (v) => {
  if (!Number.isFinite(v)) return '—';
  const s = Math.ceil(Math.abs(v) / 1000);
  return (
    (v < 0 ? '+' : '') + String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0')
  );
};
function signedTime(v) {
  if (!Number.isFinite(v)) return '—';
  return (v < 0 ? '−' : '+') + ntime(Math.abs(v));
}
function clock(t, withDate = false) {
  return typeof t !== 'number' || !Number.isFinite(t) || Math.abs(t) > 8640000000000000
    ? '—'
    : new Intl.DateTimeFormat('ja-JP', {
        timeZone: 'Asia/Tokyo',
        ...(withDate ? { month: '2-digit', day: '2-digit' } : {}),
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }).format(t);
}
function dateInput(t) {
  return typeof t === 'number' && Number.isFinite(t) && Math.abs(t + 9 * 3600000) <= 8640000000000000
    ? new Date(t + 9 * 3600000).toISOString().slice(0, 16)
    : '';
}
function parseDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?$/.test(s)) return NaN;
  return Date.parse(s + '+09:00');
}
function get(k, d) {
  if (role !== 'master') return temporaryStore.has(k) ? temporaryStore.get(k) : d;
  try {
    const x = sessionStorage.getItem(k);
    return x ? JSON.parse(x) : d;
  } catch {
    return d;
  }
}
function put(k, v) {
  if (role !== 'master') {
    temporaryStore.set(k, v);
    return true;
  }
  try {
    sessionStorage.setItem(k, JSON.stringify(v));
    return true;
  } catch {
    return false;
  }
}
function toast(s) {
  const e = $('#toast');
  e.textContent = s;
  e.style.display = 'block';
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (e.style.display = 'none'), 3500);
}
let lastSyncAt = 0,
  offlineSince = 0,
  snapshotSince = 0;
function hms(v) {
  if (!Number.isFinite(v)) return '—';
  const s = Math.ceil(Math.abs(v) / 1000);
  return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60]
    .map((n) => String(n).padStart(2, '0'))
    .join(':');
}
function refreshSyncBadge() {
  const status = $('#connection'),
    detail = $('#syncdetail');
  if (!status || !detail) return;
  const t = Date.now(),
    problem = !V && !!snapshotProblem,
    off = !online || problem;
  const name = problem
    ? '閲覧同期エラー'
    : online
      ? '同期済み'
      : offlineSince
        ? '通信断・未同期'
        : '接続確認中';
  const time = lastSyncAt
    ? new Intl.DateTimeFormat('ja-JP', {
        timeZone: 'Asia/Tokyo',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23',
      }).format(lastSyncAt)
    : '未取得';
  const since = problem ? snapshotSince : offlineSince;
  const label = '最終取得 ' + time + (off && since ? ' ・未同期 ' + hms(t - since) : '');
  if (status.textContent !== name) status.textContent = name;
  status.classList.toggle('off', off);
  if (detail.textContent !== label) detail.textContent = label;
}
function connect(ok) {
  online = ok;
  if (ok) {
    lastSyncAt = Date.now();
    offlineSince = 0;
  } else if (!offlineSince) offlineSince = Date.now();
  refreshSyncBadge();
  if (!ok && !V)
    $$('.controls button,.exception-actions button').forEach((b) => {
      b.disabled = true;
    });
}
function selected() {
  return events.find((e) => e.id === current) || null;
}
async function api(body = null) {
  let uri = API,
    opts = { credentials: 'same-origin', cache: 'no-store' };

  if (body) {
    opts.method = 'POST';
    opts.headers = { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf };
    opts.body = JSON.stringify(body);
  }
  const start = Date.now(),
    r = await fetch(uri, opts),
    raw = await r.text();
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    const x = new Error(
      'APIがJSONを返しませんでした（HTTP ' +
        r.status +
        '）。CGIの実行権限700・Python実行パス・LF改行を確認してください。',
    );
    x.status = r.status;
    throw x;
  }
  if (!r.ok || data.error) {
    const x = new Error(data.error || 'サーバー通信エラー（HTTP ' + r.status + '）');
    x.status = r.status;
    throw x;
  }
  if (data.apiVersion !== '2.2.0') {
    const x = new Error('画面とCGIの版が一致しません。両方をv2.2.0に更新し、画面を再読み込みしてください。');
    x.status = 503;
    throw x;
  }
  if (data.serverNow) offset = data.serverNow - (start + Date.now()) / 2;
  connect(true);
  if (!V) snapshotNotice(data);
  return data;
}
function snapshotNotice(d) {
  const msg = d.snapshotError || '';
  if (msg) {
    if (!snapshotProblem) snapshotSince = Date.now();
    if (msg !== snapshotProblem) toast(msg);
  } else snapshotSince = 0;
  snapshotProblem = msg;
  refreshSyncBadge();
}
function viewPath() {
  const id = query.get('id') || '',
    token = query.get('token') || '';
  if (!/^[a-f0-9]{24,64}$/.test(id) || !/^[a-f0-9]{48}$/.test(token)) {
    const e = Error('共有リンクが不正です');
    e.status = 404;
    throw e;
  }
  return 'viewer-state/' + id + '-' + token + '.json';
}
async function viewData() {
  const headers = {};
  if (viewETag && viewCache) headers['If-None-Match'] = viewETag;
  const t0 = Date.now(),
    r = await fetch(viewPath(), {
      credentials: 'omit',
      cache: 'no-store',
      headers,
      referrerPolicy: 'no-referrer',
    }),
    t1 = Date.now();
  if (r.status === 404 || r.status === 403) {
    viewCache = null;
    viewETag = '';
    const e = Error('閲覧用情報がありません。共有URLまたは管理者の初回更新を確認してください。');
    e.status = 404;
    throw e;
  }
  if (!r.ok && r.status !== 304) throw Error('閲覧情報取得エラー（HTTP ' + r.status + '）');
  // HTTP Date is fresh even on a 304; it is seconds-precision rather than the snapshot's generation time.
  const date = Date.parse(r.headers.get('date') || '');
  if (Number.isFinite(date)) offset = date + 500 - (t0 + t1) / 2;
  if (r.status === 304) {
    if (!viewCache) throw Error('再読み込みしてください');
    connect(true);
    return viewCache;
  }
  const data = await r.json();
  if (
    !data?.event ||
    data.event.id !== query.get('id') ||
    !Number.isInteger(data.event.rev) ||
    !Array.isArray(data.event.slots) ||
    !Array.isArray(data.event.logs)
  )
    throw Error('閲覧情報の形式が不正です');
  viewETag = r.headers.get('etag') || '';
  viewCache = data;
  connect(true);
  return data;
}
function scheduleViewer(delay = 10000 + Math.random() * 5000) {
  clearTimeout(autoPoll);
  if (!document.hidden) autoPoll = setTimeout(viewerPoll, delay);
}
async function viewerPoll() {
  if (document.hidden || viewPolling) return;
  viewPolling = true;
  clearTimeout(autoPoll);
  let delay = 10000 + Math.random() * 5000;
  try {
    const d = await viewData(),
      old = selected();
    viewFailures = 0;
    if (!old || old.rev <= d.event.rev) {
      events = [d.event];
      current = d.event.id;
      if (!old || old.rev !== d.event.rev) render();
      else tick();
    }
  } catch (e) {
    connect(false);
    viewFailures++;
    if (e.status === 404) {
      events = [];
      current = null;
      $('#app').innerHTML =
        '<section class="card error">' +
        esc(e.message) +
        '<p><button data-cmd="viewretry">再取得</button></p></section>';
      delay = 30000 + Math.random() * 15000;
    } else {
      if (!selected())
        $('#app').innerHTML =
          '<section class="card error">進行情報を取得できません。通信環境と管理者による更新を確認してください。<p><button data-cmd="viewretry">再取得</button></p></section>';
      else tick();
      delay = Math.min(60000, 10000 * Math.pow(2, Math.min(viewFailures, 3))) + Math.random() * 5000;
    }
  } finally {
    viewPolling = false;
    scheduleViewer(delay);
  }
}
function closeAccountDialogs() {
  for (const d of $$('dialog.account-dialog')) {
    if (d.open) d.close();
    d.remove();
  }
}
function setData(d) {
  if (V) {
    events = [d.event];
    current = d.event.id;
    render();
    return;
  }
  serverConfirmed = true;
  signed = !!d.auth;
  setup = !!d.setup;
  setupLocked = !!d.setupLocked;
  if (signed && !['master', 'cohost'].includes(d.role)) {
    signed = false;
    role = '';
    principal = '';
    csrf = '';
    events = [];
    current = null;
    editing = null;
    renderUnavailable('v2.2.0のCGIに更新してください。旧APIとの混在を検出しました。');
    return;
  }
  const nextRole = signed ? d.role : '',
    nextPrincipal = signed ? d.principalId : '';
  if (nextRole !== 'master') {
    try {
      sessionStorage.removeItem(DRAFT);
      sessionStorage.removeItem(SELECT);
    } catch {}
  }
  if (nextRole !== role || nextPrincipal !== principal) {
    temporaryStore.clear();
    completedViews.clear();
    liveDrafts.clear();
    editing = null;
    current = null;
    finishDrag(false);
    closeAccountDialogs();
    const share = $('dialog.share-dialog');
    if (share) {
      if (share.open) share.close();
      share.remove();
    }
  }
  role = nextRole;
  principal = nextPrincipal;
  cohosts = role === 'master' ? d.cohosts || [] : [];
  recoveryConfigured = role === 'master' && !!d.recoveryConfigured;
  if (!signed) {
    finishDrag(false);
    csrf = '';
    events = [];
    current = null;
    editing = null;
    refreshShareDialog();
    renderAuth();
    return;
  }
  csrf = d.csrf;
  events = Array.isArray(d.events) ? d.events : [];
  refreshShareDialog();
  current = d.selected || current || get(SELECT, null) || events[0]?.id || null;
  if (!events.some((e) => e.id === current)) current = events[0]?.id || null;
  put(SELECT, current);
  if (!editing) render();
  else renderConnectionOnly();
}
function renderConnectionOnly() {
  if (editing) {
    const s = $('#editorstatus');
    if (s) s.textContent = online ? 'サーバー接続中／編集中は下書きを自動保存' : '通信断中／下書きのみ保存';
  }
}
async function poll() {
  if (V) return viewerPoll();
  if (busy || drag || Date.now() < retryAt) return;
  const serial = mutationSerial;
  try {
    const d = await api();
    if (busy || drag || serial !== mutationSerial) return;
    if (
      !serverConfirmed ||
      d.auth !== signed ||
      (!signed && (!!d.setup !== setup || !!d.setupLocked !== setupLocked)) ||
      (signed &&
        (d.role !== role ||
          d.principalId !== principal ||
          JSON.stringify(d.events) !== JSON.stringify(events) ||
          (d.role === 'master' &&
            (JSON.stringify(d.cohosts || []) !== JSON.stringify(cohosts) ||
              !!d.recoveryConfigured !== recoveryConfigured))))
    )
      setData(d);
    else {
      if (signed && d.csrf) csrf = d.csrf;
      connect(true);
      snapshotNotice(d);
      renderConnectionOnly();
      if (!editing && csrf) {
        $$('.controls button,.exception-actions button').forEach((b) => {
          b.disabled = false;
        });
      }
      tick();
    }
  } catch (e) {
    retryAt = Date.now() + 10000;
    if (!serverConfirmed && !V) {
      connect(false);
      renderUnavailable(e.message);
      return;
    }
    if (busy || serial !== mutationSerial) return;
    if (e.status === 401) {
      setData({ auth: false, setup: false });
    } else {
      connect(false);
      renderConnectionOnly();
      tick();
    }
  }
}
function renderUnavailable(message) {
  $('#app').innerHTML =
    '<section class="card auth"><h1>サーバー接続エラー</h1><p class="error">' +
    esc(message) +
    '</p><p>管理者認証の前に、APIの応答を確認してください。初回設定やログインは、APIが正常になった後に表示されます。</p><div class="row"><button class="primary" data-cmd="retry">再接続</button><a class="button" href="' +
    API +
    '" target="_blank" rel="noopener noreferrer">API応答を確認</a></div></section>';
}
function renderAuth() {
  if (setupLocked) {
    $('#app').innerHTML =
      '<section class="card auth"><h1>初期登録は停止中です</h1><p>新規設置の方は、パソコンで配布物の <code>admin-tools/setup.html</code> を開き、手順に沿って照合ファイルを設置してください。有効期限は発行から1時間です。</p><p class="muted">更新後にこの表示が出た場合は、新規登録をせず、設置場所と既存のデータベースを確認してください。</p><button class="primary" data-cmd="retry">登録状態を再確認</button></section>';
    return;
  }
  const hint = setup
    ? '設置時に発行したキーを入力し、このサイト専用の管理パスワードを決めてください。'
    : 'マスター管理者はIDを空欄にします。コホストは発行されたIDとパスワードを入力してください。参加者は共有URLから閲覧できます。';
  $('#app').innerHTML =
    '<section class="card auth"><h1>' +
    (setup ? '初期設定' : '管理ログイン') +
    '</h1><p class="muted">' +
    hint +
    '</p>' +
    '<form id="authform" method="post">' +
    (setup
      ? '<label>初期設定キー<input name="key" required autocomplete="off" spellcheck="false" minlength="64" maxlength="64" pattern="[0-9a-f]{64}" type="password"></label><br>'
      : '<label>コホストID（マスターは空欄）<input name="loginId" autocomplete="username" maxlength="32" placeholder="co-…"></label><br>') +
    '<label>管理パスワード' +
    (setup ? '（15〜128文字）' : '') +
    '<input name="password" required minlength="' +
    (setup ? 15 : 10) +
    '" maxlength="128" autocomplete="' +
    (setup ? 'new-password' : 'current-password') +
    '" type="password"></label><br>' +
    (setup
      ? '<label>管理パスワード（確認）<input name="confirmPassword" type="password" required minlength="15" maxlength="128" autocomplete="new-password"></label><br>'
      : '') +
    '<button class="primary" type="submit">' +
    (setup ? '管理者を登録' : 'ログイン') +
    '</button></form>' +
    (!setup
      ? '<details class="account-recovery"><summary>マスターパスワードを忘れた場合</summary><p class="muted">事前に保存した未使用の復旧コードが必要です。この画面はコホスト用ではありません。</p><form id="recoverform" method="post"><label>復旧コード<input type="password" name="recoveryCode" required pattern="[a-f0-9]{64}" minlength="64" maxlength="64" autocomplete="off"></label><label>新しいパスワード<input type="password" name="newPassword" minlength="15" maxlength="128" required autocomplete="new-password"></label><label>新しいパスワード（確認）<input type="password" name="confirmPassword" minlength="15" maxlength="128" required autocomplete="new-password"></label><button class="danger" type="submit">パスワードを再設定</button></form></details>'
      : '') +
    '<p id="autherr" class="error"></p></section>';
  $('#authform').onsubmit = async (e) => {
    e.preventDefault();
    if (busy) return;
    busy = true;
    mutationSerial++;
    let f = new FormData(e.target);
    try {
      if (setup && f.get('password') !== f.get('confirmPassword')) {
        $('#autherr').textContent = 'パスワードが一致しません';
        return;
      }
      setData(
        await api({
          action: setup ? 'setup' : 'login',
          key: f.get('key'),
          confirmPassword: f.get('confirmPassword'),
          loginId: f.get('loginId') || '',
          password: f.get('password'),
        }),
      );
    } catch (x) {
      const err = $('#autherr');
      if (err) err.textContent = x.message;
    } finally {
      busy = false;
    }
  };
  const recover = $('#recoverform');
  if (recover)
    recover.onsubmit = async (e) => {
      e.preventDefault();
      if (busy) return;
      let f = Object.fromEntries(new FormData(e.target));
      if (f.newPassword !== f.confirmPassword) {
        $('#autherr').textContent = '新しいパスワードが一致しません';
        return;
      }
      if (!confirm('マスター管理者のパスワードを再設定します。復旧コードは失効します。続けますか？')) return;
      busy = true;
      mutationSerial++;
      try {
        const d = await api({ action: 'recover_master', ...f });
        setData(d);
        toast('パスワードを再設定しました。新しいパスワードでログインしてください。');
      } catch (x) {
        const err = $('#autherr');
        if (err) err.textContent = x.message;
      } finally {
        busy = false;
      }
    };
}
function pending(e) {
  const done = new Set(e.logs.map((l) => l.id));
  return e.slots.filter((s) => !done.has(s.id));
}
function active(e) {
  return e?.run ? e.slots.find((s) => s.id === e.run.id) : pending(e)[0];
}
function rest(e, t = now()) {
  let r = e.run;
  return r ? (r.since === null ? r.remaining : r.deadline - t) : (active(e)?.duration || 0) * 1000;
}
function plan(e) {
  let t = e.start;
  const byid = new Map(e.slots.map((s) => [s.id, s]));
  return (e.planSlots || e.slots).map((x) => {
    const s = { ...byid.get(x.id), duration: x.duration };
    let start = t;
    t += s.duration * 1000;
    return { ...s, start, end: t };
  });
}
const liveDrafts = new Map();
const liveKey = (e, id) => e.id + ':' + id;
function liveLocked(e, id) {
  return e.phase === 'done' || e.logs.some((l) => l.id === id) || e.run?.id === id;
}
function canLiveSwap(e, from, to) {
  return (
    !!e &&
    from >= 0 &&
    to >= 0 &&
    from < e.slots.length &&
    to < e.slots.length &&
    !e.slots.slice(Math.min(from, to), Math.max(from, to) + 1).some((s) => liveLocked(e, s.id))
  );
}
function liveTotal(e, s, t = now()) {
  const r = e.run;
  if (r?.id !== s.id) return s.duration;
  const elapsed = r.elapsed + (r.since === null ? 0 : Math.max(0, t - r.since));
  return Math.round((elapsed + rest(e, t)) / 1000);
}
function liveDuration(e, s, l) {
  const value = liveTotal(e, s),
    original = plan(e).find((x) => x.id === s.id)?.duration ?? s.duration;
  let summary =
    '<span class="live-duration-value">' +
    ntime(value * 1000) +
    '</span>' +
    (original !== value
      ? '<small class="muted live-original">予定 ' + ntime(original * 1000) + '</small>'
      : '');
  if (V || l || e.phase === 'done') return summary;
  const draft = liveDrafts.get(liveKey(e, s.id)),
    d = draft || { mins: Math.floor(Math.max(0, value) / 60), secs: Math.max(0, value) % 60 };
  const disabled = online && csrf ? '' : ' disabled';
  return (
    '<div class="live-duration">' +
    summary +
    '<div class="live-inputs noprint"><label>分<input type="number" inputmode="numeric" name="liveMins" min="0" max="720" step="1" value="' +
    esc(d.mins) +
    '"' +
    disabled +
    '></label><label>秒<input type="number" inputmode="numeric" name="liveSecs" min="0" max="59" step="1" value="' +
    esc(d.secs) +
    '"' +
    disabled +
    '></label><button data-cmd="liveset"' +
    disabled +
    '>反映</button></div><div class="live-step noprint"><button data-cmd="liveminus"' +
    disabled +
    '>−15秒</button><button data-cmd="liveplus"' +
    disabled +
    '>＋15秒</button></div></div>'
  );
}
function liveMove(e, from, to) {
  if (!canLiveSwap(e, from, to)) return toast('進行中・終了済みの枠は移動できません');
  const order = e.slots.map((s) => s.id),
    item = order.splice(from, 1)[0];
  order.splice(to, 0, item);
  return mutate('live_order', { order }, e);
}

// Fixed original plan vs. revised schedule (actual times for finished rows, forecasts for the rest).
function revisedSchedule(e, t = now()) {
  const logs = new Map(e.logs.map((l) => [l.id, l])),
    r = e.run,
    rows = new Map();
  // Before the event starts, do not anticipate a start earlier than planned unless it already began.
  const began = e.logs.some((l) => Number.isFinite(l.start));
  let cursor = began ? t : Math.max(t, e.start),
    pendingCount = 0;
  for (const s of e.slots) {
    const l = logs.get(s.id);
    if (l) {
      rows.set(s.id, {
        start: l.start,
        end: l.end,
        status: l.skipped ? 'スキップ' : '実績',
        noStart: !Number.isFinite(l.start),
      });
      continue;
    }
    pendingCount++;
    if (r && s.id === r.id) {
      const end = t + Math.max(0, rest(e, t));
      rows.set(s.id, {
        start: r.start,
        end,
        status: e.phase === 'paused' ? '一時停止中・見込み' : '進行中・見込み',
      });
      cursor = end;
    } else {
      const end = cursor + s.duration * 1000;
      rows.set(s.id, { start: cursor, end, status: '見込み' });
      cursor = end;
    }
  }
  // The end of the last actual slot fixes the forecast when no slots remain.
  // The explicit event-end timestamp becomes authoritative once the event is closed.
  const last = e.logs.reduce((v, l) => (Number.isFinite(l.end) ? Math.max(v, l.end) : v), -Infinity);
  const predicted = e.finishedAt ?? (pendingCount ? cursor : Number.isFinite(last) ? last : t);
  return { rows, predicted };
}
function revisedText(r) {
  if (!r || r.noStart) return '—';
  return clock(r.start) + '–' + clock(r.end);
}
function projection(e, t = now(), revised = revisedSchedule(e, t)) {
  const predicted = revised.predicted,
    planned = plan(e).at(-1)?.end || e.start;
  return { predicted, delta: predicted - planned, margin: e.end - predicted, left: e.end - t };
}
function completedView(e) {
  const signature = e.logs.map((l) => l.id).join(',');
  let state = completedViews.get(e.id);
  // Fold newly completed programs again; preserve manual expansion across ordinary renders.
  if (!state || state.signature !== signature) {
    state = { signature, expanded: false };
    completedViews.set(e.id, state);
  }
  return state;
}
function upcomingLabel(s) {
  return s ? esc(s.title) + (s.performer ? ' / ' + esc(s.performer) : '') : '—';
}
function breakNotice(e, t = now()) {
  const a = active(e),
    r = e.run;
  if (!a || a.kind !== 'break' || !r) return '';
  if (e.phase === 'paused') return '休憩一時停止中（再開後に終了時刻を更新）';
  if (e.phase !== 'running') return '';
  // The deadline is server time and changes on live adjustment/resume.
  const end = r.deadline,
    over = t >= end;
  return (
    clock(end, dateInput(t).slice(0, 10) !== dateInput(end).slice(0, 10)) +
    'まで休憩' +
    (over ? '（予定時刻超過）' : '')
  );
}
function render() {
  if (editing && !V) return renderEditor();
  const e = selected();
  if (!V && !signed) return renderAuth();
  document.body.classList.toggle('stage', stage);
  const menuOpen = !!$('.management-menu')?.open,
    exceptionOpen = !!$('.exception-actions')?.open;
  const master = role === 'master';
  let head = V
    ? ''
    : '<details class="card management-menu noprint" ' +
      (!e || menuOpen ? 'open' : '') +
      '><summary>イベント管理・設定 <span>' +
      (master ? 'マスター管理者' : '担当イベント・コホスト') +
      '</span></summary><div class="management-body"><h3>イベント選択・作成</h3><div class="row"><select id="eventselect" class="eventselect" aria-label="イベント選択">' +
      events
        .map(
          (x) =>
            '<option value="' +
            esc(x.id) +
            '" ' +
            (x.id === current ? 'selected' : '') +
            '>' +
            esc(x.name) +
            '</option>',
        )
        .join('') +
      '</select>' +
      (master
        ? '<button data-cmd="new">＋ 新規イベント</button><button data-cmd="import">JSON復元</button><input id="importfile" type="file" accept=".json,application/json" class="hide">'
        : '') +
      '</div>' +
      (e
        ? '<h3>設定・共有</h3><div class="row"><button data-cmd="edit">編集</button>' +
          (master
            ? '<button data-cmd="clone">複製・テンプレート</button><button data-cmd="cohosts">コホスト管理</button>'
            : '') +
          '<button data-cmd="share">参加者URL</button><button data-cmd="openstage">ステージを別窓表示</button></div><h3>記録・出力</h3><div class="row"><button data-cmd="json">JSONバックアップ</button><button data-cmd="csv">実績CSV</button><button data-cmd="print">印刷・PDF</button></div>'
        : '') +
      (master
        ? '<h3>ログイン・セキュリティ</h3><div class="row"><button data-cmd="security">マスターパスワード・復旧設定</button>' +
          (recoveryConfigured ? '' : '<span class="error">復旧コード未発行</span>') +
          '</div>'
        : '') +
      '<div class="row settings-bottom"><button data-cmd="logout">ログアウト</button>' +
      (e && master ? '<button data-cmd="delete" class="danger">イベント削除</button>' : '') +
      '</div></div></details>';
  if (!e) {
    $('#app').innerHTML =
      head +
      '<section class="card"><h1>' +
      (master ? 'イベントを作成' : '担当イベントがありません') +
      '</h1><p>' +
      (master
        ? '新規イベントから、開催日時・演者・演目・持ち時間を登録してください。'
        : 'マスター管理者へお問い合わせください。') +
      '</p></section>';
    return;
  }
  let actions = V
    ? '<div class="row noprint stage-switch"><button data-cmd="stage">' +
      (stage ? '← 通常表示' : 'ステージ表示') +
      '</button><button data-cmd="full">' +
      (document.fullscreenElement ? '全画面解除' : '全画面') +
      '</button></div>'
    : '';
  let a = active(e),
    p = e.phase === 'done' ? [] : pending(e).filter((s) => s.id !== a?.id),
    next = p[0],
    afterNext = p[1],
    completed = completedView(e);
  let disabled = online && csrf ? '' : ' disabled';
  let controls = V
    ? ''
    : '<div class="controls noprint"><div class="primary-controls">' +
      (e.phase === 'ready' && a
        ? '<button data-cmd="start" class="primary"' + disabled + '>▶ 開始</button>'
        : '') +
      (e.phase === 'running' ? '<button data-cmd="pause"' + disabled + '>Ⅱ 一時停止</button>' : '') +
      (e.phase === 'paused'
        ? '<button data-cmd="resume" class="primary"' + disabled + '>▶ 再開</button>'
        : '') +
      (e.run ? '<button data-cmd="finish" class="primary"' + disabled + '>■ 終了・実績記録</button>' : '') +
      (!a && !e.run && e.phase !== 'done'
        ? '<button data-cmd="end" class="primary"' + disabled + '>イベント終了</button>'
        : '') +
      '</div>' +
      (e.run
        ? '<div class="adjust-controls"><button data-cmd="adjust" data-sec="60"' +
          disabled +
          '>＋1分</button><button data-cmd="adjust" data-sec="-60"' +
          disabled +
          '>−1分</button><button data-cmd="customadjust"' +
          disabled +
          '>任意調整</button></div>'
        : '') +
      '</div>' +
      (e.run
        ? '<p class="muted autoprog-note">終了・実績記録すると次の枠を開始します。最終枠はイベント終了となります。</p>'
        : '') +
      '<details class="exception-actions noprint" ' +
      (exceptionOpen ? 'open' : '') +
      '><summary>例外操作・リセット</summary><p class="muted">通常進行では使用しません。</p><div class="row">' +
      (a && e.phase !== 'done'
        ? '<button data-cmd="skip" class="danger"' + disabled + '>スキップ</button>'
        : '') +
      (e.run
        ? '<button data-cmd="reset_current" class="danger"' + disabled + '>現在進行をリセット</button>'
        : '') +
      '<button data-cmd="reset" class="danger"' +
      disabled +
      '>全体リセット</button></div></details>';
  const revisePlan = new Map(plan(e).map((s) => [s.id, s])),
    revised = revisedSchedule(e);
  const focusEl = document.activeElement,
    focusRow = focusEl?.closest('tr[data-slot-id]'),
    focusName = focusEl?.name,
    focusId = focusRow?.dataset.slotId;
  let table = e.slots
    .map((s, i) => {
      let l = e.logs.find((x) => x.id === s.id),
        cl = s.id === e.run?.id ? 'active' : l ? 'done' : '',
        st = l ? (l.skipped ? 'スキップ' : '完了') : s.id === e.run?.id ? '進行中' : '予定';
      const original = revisePlan.get(s.id);
      return (
        '<tr role="row" class="' +
        cl +
        '" data-kind="' +
        colorKind(s.kind) +
        '" data-slot-id="' +
        esc(s.id) +
        '"><td role="cell" data-label="順番">' +
        (i + 1) +
        (!V && !liveLocked(e, s.id)
          ? '<div class="live-sort noprint"><button class="live-drag" type="button" aria-label="演目 ' +
            (i + 1) +
            ' をドラッグして並べ替え" ' +
            disabled +
            '>⠿</button><button data-cmd="liveup" aria-label="上へ" ' +
            (canLiveSwap(e, i, i - 1) ? disabled : 'disabled') +
            '>↑</button><button data-cmd="livedown" aria-label="下へ" ' +
            (canLiveSwap(e, i, i + 1) ? disabled : 'disabled') +
            '>↓</button></div>'
          : '') +
        '</td><td role="cell" data-label="演目"><span class="tag">' +
        label[s.kind] +
        '</span><br>' +
        esc(s.title) +
        '</td><td role="cell" data-label="演者">' +
        esc(s.performer) +
        '</td><td role="cell" data-label="予定時刻" class="time">' +
        clock(original.start) +
        '–' +
        clock(original.end) +
        '</td><td role="cell" data-label="修正時刻" class="time revised-time"><span class="revised-value">' +
        revisedText(revised.rows.get(s.id)) +
        '</span><small class="revised-status">' +
        revised.rows.get(s.id).status +
        '</small></td><td role="cell" data-label="持ち時間" class="time">' +
        liveDuration(e, s, l) +
        '</td><td role="cell" data-label="実績時刻" class="time">' +
        (l ? clock(l.start) + '–' + clock(l.end) : '—') +
        '</td><td role="cell" data-label="実績" class="time">' +
        (l ? ntime(l.actual * 1000) : '—') +
        '</td><td role="cell" data-label="状況" class="slot-status">' +
        st +
        '</td></tr>'
      );
    })
    .join('');
  $('#app').innerHTML =
    '<section class="card event-heading"><div class="row between"><div><h1>' +
    esc(e.name) +
    '</h1><p class="muted event-dates">' +
    clock(e.start, true) +
    ' ～ ' +
    clock(e.end, true) +
    ' JST</p></div>' +
    (!V ? '<span class="pill">' + (e.phase === 'done' ? '終了' : '本番進行') + '</span>' : '') +
    actions +
    '</div></section>' +
    head +
    '<section class="card timer-panel"><div class="timer"><div class="phase" id="phase">' +
    phaseLabel[e.phase] +
    '</div><div class="who">' +
    (a ? upcomingLabel(a) : e.phase === 'done' ? 'イベント終了' : 'すべての演目終了') +
    '</div><div class="break-until" id="breakUntil"' +
    (breakNotice(e) ? '' : ' hidden') +
    '>' +
    esc(breakNotice(e)) +
    '</div><div id="timer" class="number" aria-label="残り時間">--:--</div><div class="progress"><span id="progress"></span></div><div class="upcoming"><div class="next"><span>次回</span> <strong>' +
    upcomingLabel(next) +
    '</strong></div><div class="next after-next"><span>次々回</span> <strong>' +
    upcomingLabel(afterNext) +
    '</strong></div></div></div>' +
    controls +
    '</section>' +
    '<section id="metrics" class="card grid stagehide"><div class="metric"><span>イベント終了まで</span><b id="eventLeft">--</b></div><div class="metric"><span>押し (+) / 巻き (−)</span><b id="delay">--</b></div><div class="metric"><span>終演余裕 / 超過</span><b id="margin">--</b><small id="forecast"></small></div></section>' +
    '<section class="card schedule' +
    (completed.expanded ? ' completed-expanded' : '') +
    '"><div class="row between schedule-heading"><h2>タイムテーブル</h2><span class="muted">' +
    e.logs.length +
    ' / ' +
    e.slots.length +
    ' 完了</span></div>' +
    (e.logs.length
      ? '<button class="completed-toggle noprint" type="button" data-cmd="togglecompleted" aria-expanded="' +
        completed.expanded +
        '" aria-controls="schedule-rows">' +
        (completed.expanded ? '▾ 進行済みを折りたたむ' : '▸ 進行済み ' + e.logs.length + '件を表示') +
        '</button>'
      : '') +
    (V
      ? '<div class="selectwait noprint"><label>自分の出番<select id="myturn"><option value="">選択して表示</option>' +
        e.slots
          .map(
            (s) =>
              '<option value="' +
              s.id +
              '" ' +
              (selectedSlot === s.id ? 'selected' : '') +
              '>' +
              esc(s.performer || s.title) +
              '：' +
              esc(s.title) +
              '</option>',
          )
          .join('') +
        '</select></label><b id="mywait"></b></div>'
      : '') +
    '<p class="muted schedule-note">予定時刻は登録時の計画、修正時刻は実績と現在の進行に基づく見込みです。' +
    (!V ? ' 持ち時間は分・秒を入力して反映、±15秒で直接調整。⠿で未実施枠の順番変更。' : '') +
    '</p><div class="overflow"><table role="table" aria-label="タイムテーブル"><thead role="rowgroup"><tr role="row"><th scope="col">#</th><th scope="col">演目</th><th scope="col">演者</th><th scope="col">予定時刻</th><th scope="col">修正時刻</th><th scope="col">持ち時間</th><th scope="col">実績時刻</th><th scope="col">実績</th><th scope="col">状況</th></tr></thead><tbody id="schedule-rows" role="rowgroup">' +
    table +
    '</tbody></table></div></section>';
  if (focusId && ['liveMins', 'liveSecs'].includes(focusName)) {
    $$('.schedule tr')
      .find((r) => r.dataset.slotId === focusId)
      ?.querySelector('[name=' + focusName + ']')
      ?.focus({ preventScroll: true });
  }
  tick();
}
function tick() {
  refreshSyncBadge();
  const e = selected();
  if (!e || editing) return;
  const t = now(),
    a = active(e),
    r = e.run,
    left = rest(e, t),
    revised = revisedSchedule(e, t),
    p = projection(e, t, revised),
    tm = $('#timer');
  $$('.schedule tbody tr[data-slot-id]').forEach((row) => {
    const r = revised.rows.get(row.dataset.slotId),
      v = $('.revised-value', row),
      st = $('.revised-status', row);
    if (!r || !v || !st) return;
    const val = revisedText(r);
    if (v.textContent !== val) v.textContent = val;
    if (st.textContent !== r.status) st.textContent = r.status;
  });
  const bn = $('#breakUntil');
  if (bn) {
    const v = breakNotice(e, t);
    if (bn.textContent !== v) bn.textContent = v;
    bn.hidden = !v;
  }
  if (tm) {
    tm.textContent = ntime(left);
    tm.className = 'number' + (left <= 60000 && a ? ' red' : left <= 180000 && a ? ' yellow' : '');
  }
  const el = $('#eventLeft');
  if (el) {
    el.textContent = (p.left < 0 ? '+' : '') + hms(p.left);
    el.className = p.left < 0 ? 'error' : '';
  }
  const dl = $('#delay');
  if (dl) {
    dl.textContent = (p.delta < 0 ? '−' : '+') + hms(p.delta);
    dl.className = p.delta > 0 ? 'warn' : p.delta < 0 ? 'ok' : '';
  }
  const ma = $('#margin');
  if (ma) {
    ma.textContent = (p.margin < 0 ? '超過 ' : '余裕 ') + hms(p.margin);
    ma.className = p.margin < 0 ? 'error' : 'ok';
  }
  const fc = $('#forecast');
  if (fc) fc.textContent = '終演見込み ' + clock(p.predicted);
  const pr = $('#progress');
  if (pr) pr.style.width = (a ? Math.max(0, Math.min(100, 100 * (1 - left / (a.duration * 1000)))) : 0) + '%';
  const mw = $('#mywait');
  if (mw && selectedSlot) {
    const done = e.logs.find((x) => x.id === selectedSlot),
      p = pending(e);
    let target = p.findIndex((s) => s.id === selectedSlot);
    if (done) mw.textContent = done.skipped ? 'スキップ済み' : '終了済み';
    else if (target < 0) mw.textContent = '—';
    else if (a?.id === selectedSlot) mw.textContent = '現在の出番';
    else {
      let wait =
        p.slice(0, target).reduce((v, s) => v + (s.id === r?.id ? Math.max(0, left) : s.duration * 1000), 0) +
        (!r ? Math.max(0, e.start - t) : 0);
      mw.textContent = '出番まで 約' + ntime(wait);
    }
  }
  if (!V && e.bell && r && e.phase === 'running' && online) {
    let key = r.id + ':' + r.deadline;
    let s = left <= 0 ? 'end' : left <= 60000 ? '1' : left <= 180000 ? '3' : '';
    if (s && lastAudio !== key + s) {
      lastAudio = key + s;
      beep(s === 'end' ? 2 : 1);
    }
  }
}
let audio;
function armAudio() {
  try {
    audio = audio || new (window.AudioContext || window.webkitAudioContext)();
    audio.resume();
  } catch {}
}
function beep(count) {
  if (!audio || audio.state !== 'running') return;
  for (let i = 0; i < count; i++) {
    const o = audio.createOscillator(),
      g = audio.createGain(),
      t = audio.currentTime + i * 0.35;
    o.frequency.value = 840;
    g.gain.setValueAtTime(0.025, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.23);
    o.connect(g);
    g.connect(audio.destination);
    o.start(t);
    o.stop(t + 0.24);
  }
}
function draftKey() {
  return editing?.id || 'new';
}
function newEditor(existing) {
  validationShown = false;
  const saved = get(DRAFT, {}),
    base = existing
      ? structuredClone(existing)
      : { name: '', start: Date.now(), end: Date.now() + 3600000, slots: [], bell: false };
  const old = saved[base.id || 'new'];
  editing = old && confirm('このイベントの下書きを復元しますか？') ? old : base;
  if (existing && editing.rev !== existing.rev) {
    if (confirm('サーバーの更新が下書きより新しい状態です。下書きを元に編集し直しますか？'))
      editing.rev = existing.rev;
    else editing = base;
  }
  renderEditor();
}
function syncEditor() {
  if (!editing) return;
  editing.name = $('#editname').value;
  editing.start = parseDate($('#editstart').value);
  editing.end = parseDate($('#editend').value);
  editing.bell = $('#editbell').checked;
  editing.slots = $$('.slot').map((el, i) => ({
    id: el.dataset.id,
    kind: $('[name=kind]', el).value,
    title: $('[name=title]', el).value,
    performer: $('[name=performer]', el).value,
    duration: Number($('[name=mins]', el).value) * 60 + Number($('[name=secs]', el).value),
  }));
  const d = get(DRAFT, {});
  const { viewToken, ...draft } = editing;
  d[draftKey()] = draft;
  const ok = put(DRAFT, d);
  $('#editorstatus').textContent = ok
    ? '下書きを' +
      (role === 'master' ? 'このタブ' : 'ログイン中のメモリー') +
      'に保存済み' +
      (!online ? '（通信断・未同期）' : '')
    : '下書き保存失敗。JSONを保存してください';
}
function renderEditor() {
  validationShown = false;
  const e = editing;
  $('#app').innerHTML =
    '<section class="card editor"><div class="row between"><h1>' +
    (e.id ? 'イベント編集' : '新規イベント') +
    '</h1><button data-cmd="cancel">管理画面へ</button></div><p class="muted">日時は日本時間（JST）。日をまたぐ場合は終了日を翌日に。演目・演者のどちらかを入力し、持ち時間は分・秒で設定。下書きは' +
    (role === 'master' ? 'このタブでログインしている間だけ' : 'ログイン中のメモリーにだけ') +
    '保存されます。' +
    (e.planSlots ? ' 順番や持ち時間を変更して保存すると、予定時刻の基準も再設定されます。' : '') +
    '</p>' +
    '<div class="formrow"><label>イベント名<input id="editname" maxlength="120" value="' +
    esc(e.name) +
    '"></label><label>開始日時<input id="editstart" type="datetime-local" value="' +
    dateInput(e.start) +
    '"></label><label>終了日時<input id="editend" type="datetime-local" value="' +
    dateInput(e.end) +
    '"></label></div><label class="check"><input type="checkbox" id="editbell" ' +
    (e.bell ? 'checked' : '') +
    '>残り3分・1分・超過時に管理画面で予鈴を鳴らす（初期値OFF）</label>' +
    '<div class="row between" style="margin-top:18px"><h2>演目・転換・休憩</h2><span id="capacity" class="muted"></span></div><p class="muted dragtip">カード間の＋で新しい枠を挿入。左の ⇅ ハンドルで順番変更（スマホ対応）。進行中・実績確定済みの枠の位置は固定されます。</p><div class="slots">' +
    insertPoint(0) +
    e.slots
      .map(
        (s, i) =>
          '<div class="slot" data-kind="' +
          colorKind(s.kind) +
          '" data-id="' +
          s.id +
          '"><button type="button" class="drag-handle" aria-label="演目 ' +
          (i + 1) +
          ' をドラッグして並べ替え" title="ドラッグして並べ替え" ' +
          (lockedSlot(s.id) ? 'disabled' : '') +
          '>⠿ <span>' +
          (i + 1) +
          '</span></button><label>区分<select name="kind">' +
          Object.entries(label)
            .map(
              ([k, v]) =>
                '<option value="' + k + '" ' + (s.kind === k ? 'selected' : '') + '>' + v + '</option>',
            )
            .join('') +
          '</select></label><label>演目<input name="title" maxlength="120" value="' +
          esc(s.title) +
          '"></label><label>演者<input name="performer" maxlength="120" value="' +
          esc(s.performer) +
          '"></label><div class="grid2"><label>分<input type="number" min="0" max="720" name="mins" value="' +
          Math.floor(s.duration / 60) +
          '"></label><label>秒<input type="number" min="0" max="59" name="secs" value="' +
          Math.floor(s.duration % 60) +
          '"></label></div><div class="row"><button data-cmd="up" data-index="' +
          i +
          '" ' +
          (i === 0 || !canSwap(i, i - 1) ? 'disabled' : '') +
          ' aria-label="上へ">↑</button><button data-cmd="down" data-index="' +
          i +
          '" ' +
          (i === e.slots.length - 1 || !canSwap(i, i + 1) ? 'disabled' : '') +
          ' aria-label="下へ">↓</button><button data-cmd="remove" data-index="' +
          i +
          '" class="danger" ' +
          (lockedSlot(s.id) ? 'disabled title="進行・確定済みのため削除できません"' : '') +
          ' aria-label="演目削除">削除</button></div><small class="slotplan"></small></div>' +
          insertPoint(i + 1),
      )
      .join('') +
    '</div>' +
    '<div class="row"><button data-cmd="add" data-kind="music">＋ 演目</button><button data-cmd="add" data-kind="change">＋ 転換</button><button data-cmd="add" data-kind="break">＋ 休憩</button><button data-cmd="add" data-kind="other">＋ その他</button></div><div class="row" style="margin-top:18px"><button class="primary" data-cmd="save">サーバーに保存</button><button data-cmd="draftjson">下書きJSON</button><span id="editorstatus" class="muted"></span></div><div id="validation" class="validation hide" role="alert"></div></section>';
  $('#app').oninput = () => {
    syncEditor();
    editorPlan();
    if (validationShown) validateEditor(false);
  };
  editorPlan();
  renderConnectionOnly();
}
// Keep validation aligned with the server and tell the owner exactly where to fix the draft.
function clearValidation() {
  $$('.invalid-field').forEach((el) => {
    el.classList.remove('invalid-field');
    el.removeAttribute('aria-invalid');
    el.removeAttribute('aria-describedby');
  });
  $$('.field-error').forEach((el) => el.remove());
  $$('.slot-invalid').forEach((el) => el.classList.remove('slot-invalid'));
  const box = $('#validation');
  if (box) {
    box.classList.add('hide');
    box.replaceChildren();
  }
}
function validateEditor(focusFirst = true) {
  clearValidation();
  const errors = [];
  function add(el, msg, row = null) {
    if (!el) return;
    let id = 'err-' + errors.length;
    el.classList.add('invalid-field');
    el.setAttribute('aria-invalid', 'true');
    el.setAttribute('aria-describedby', id);
    let note = document.createElement('small');
    note.className = 'field-error';
    note.id = id;
    note.textContent = msg;
    el.insertAdjacentElement('afterend', note);
    if (row) row.classList.add('slot-invalid');
    errors.push({ el, msg });
  }
  const n = $('#editname'),
    a = $('#editstart'),
    b = $('#editend'),
    name = editing.name.trim();
  if (!name) add(n, 'イベント名を入力してください。');
  else if (name.length > 120) add(n, 'イベント名は120文字以内にしてください。');
  if (!Number.isFinite(editing.start)) add(a, '開始日時を入力してください。');
  else if (editing.start < 0 || editing.start > 4102444800000) add(a, '開始日時が範囲外です。');
  if (!Number.isFinite(editing.end)) add(b, '終了日時を入力してください。');
  else if (editing.end < 0 || editing.end > 4102444800000) add(b, '終了日時が範囲外です。');
  else if (Number.isFinite(editing.start) && editing.end <= editing.start)
    add(b, '終了日時は開始より後にしてください。日付をまたぐ場合は翌日 00:00 以降にします。');
  else if (Number.isFinite(editing.start) && editing.end - editing.start > 7 * 86400000)
    add(b, 'イベントの期間は7日以内にしてください。');
  const rows = $$('.slot');
  if (rows.length > 300) add(n, '演目・転換・休憩の登録は合計300件以内にしてください。');
  rows.forEach((row, i) => {
    const s = editing.slots[i],
      tag = '第' + (i + 1) + '行（' + label[s.kind] + '）：',
      title = $('[name=title]', row),
      perf = $('[name=performer]', row),
      mins = $('[name=mins]', row),
      secs = $('[name=secs]', row);
    // MC, transitions, breaks etc can use their section type as a title.
    // Performer-only open sessions use a visible "演奏" default.
    if (!s.title.trim() && s.kind === 'music' && !s.performer.trim())
      add(title, tag + '演目名または演者名を入力してください。', row);
    if (s.title.trim().length > 120) add(title, tag + '演目名は120文字以内です。', row);
    if (s.performer.trim().length > 120) add(perf, tag + '演者は120文字以内です。', row);
    const m = mins.value === '' ? 0 : Number(mins.value),
      sec = secs.value === '' ? 0 : Number(secs.value),
      mOK = !mins.validity.badInput && Number.isInteger(m) && m >= 0 && m <= 720,
      sOK = !secs.validity.badInput && Number.isInteger(sec) && sec >= 0 && sec <= 59;
    if (!mOK) add(mins, tag + '分は0〜720の整数にしてください。', row);
    if (!sOK) add(secs, tag + '秒は0〜59の整数にしてください。', row);
    if (mOK && sOK && (!Number.isFinite(s.duration) || s.duration < 1 || s.duration > 43200))
      add(mins, tag + '持ち時間は1秒〜12時間（720分）です。', row);
  });
  if (errors.length) {
    validationShown = true;
    const box = $('#validation');
    box.classList.remove('hide');
    const title = document.createElement('strong');
    title.textContent = '保存できません：入力内容を確認してください（' + errors.length + '件）';
    box.appendChild(title);
    const list = document.createElement('ul');
    errors.forEach(({ msg, el }) => {
      const li = document.createElement('li'),
        button = document.createElement('button');
      button.type = 'button';
      button.className = 'error-link';
      button.textContent = msg;
      button.onclick = () => {
        el.scrollIntoView({ block: 'center' });
        el.focus({ preventScroll: true });
      };
      li.appendChild(button);
      list.appendChild(li);
    });
    box.appendChild(list);
    if (focusFirst) {
      toast(errors[0].msg);
      errors[0].el.scrollIntoView({ block: 'center' });
      errors[0].el.focus({ preventScroll: true });
    }
    return false;
  }
  validationShown = false;
  return true;
}
function applyOptionalTitles() {
  $$('.slot').forEach((row, i) => {
    const s = editing.slots[i];
    if (!s.title.trim()) $('[name=title]', row).value = label[s.kind];
  });
  syncEditor();
  editorPlan();
}
function lockedSlot(id) {
  const live = editing?.id ? events.find((ev) => ev.id === editing.id) : null;
  return (
    (!!live && (live.run?.id === id || live.logs.some((l) => l.id === id))) ||
    (!!editing?.importPending && Array.isArray(editing.logs) && editing.logs.some((l) => l.id === id))
  );
}
// Include boundary positions 0..length; never shift a running/recorded slot.
function canInsertAt(index) {
  if (
    !editing ||
    !Number.isInteger(index) ||
    index < 0 ||
    index > editing.slots.length ||
    editing.slots.length >= 300
  )
    return false;
  const live = editing.id ? events.find((ev) => ev.id === editing.id) : null;
  if (live?.phase === 'done') return false;
  return !editing.slots.slice(index).some((s) => lockedSlot(s.id));
}
function insertPoint(index) {
  const allowed = canInsertAt(index),
    where =
      index === 0
        ? '先頭'
        : index === editing.slots.length
          ? '末尾'
          : '第' + index + '枠と第' + (index + 1) + '枠の間';
  const why = allowed
    ? where + 'に枠を追加'
    : '進行・確定済みの位置、終了済み、または最大件数のため挿入できません';
  return (
    '<div class="insert-point" data-boundary="' +
    index +
    '"><span class="insert-line"></span><button type="button" class="insert-trigger" data-cmd="insertmenu" data-index="' +
    index +
    '" aria-label="' +
    esc(why) +
    '" aria-expanded="false" title="' +
    esc(why) +
    '" ' +
    (allowed ? '' : 'disabled') +
    '>＋</button><span class="insert-line"></span><div class="insert-menu" hidden role="group" aria-label="追加する枠の区分">' +
    Object.entries(label)
      .map(
        ([k, v]) =>
          '<button type="button" data-cmd="insert" data-kind="' +
          k +
          '" data-index="' +
          index +
          '">' +
          v +
          '</button>',
      )
      .join('') +
    '</div></div>'
  );
}
function closeInsertMenus(except = null) {
  $$('.insert-point').forEach((p) => {
    if (p === except) return;
    const menu = $('.insert-menu', p),
      btn = $('.insert-trigger', p);
    if (menu) menu.hidden = true;
    if (btn) btn.setAttribute('aria-expanded', 'false');
  });
}
function newSlot(kind) {
  if (!Object.prototype.hasOwnProperty.call(label, kind)) return null;
  return {
    id: uid(),
    kind,
    title: kind === 'change' ? '転換' : kind === 'break' ? '休憩' : '',
    performer: '',
    duration: kind === 'music' ? 600 : 300,
  };
}
function insertSlot(index, kind) {
  if (!editing) return;
  syncEditor();
  if (!canInsertAt(index)) {
    closeInsertMenus();
    toast('進行中・実績確定済みの枠より前には追加できません（完了済み・最大300件も対象外）');
    return;
  }
  const item = newSlot(kind);
  if (!item) return;
  editing.slots.splice(index, 0, item);
  renderEditor();
  syncEditor();
  editorPlan();
  const added = $$('.slot').find((el) => el.dataset.id === item.id);
  if (added) {
    added.scrollIntoView({ block: 'nearest' });
    const title = $('[name=title]', added);
    title.focus({ preventScroll: true });
    if (title.value) title.select();
  }
  toast('第' + (index + 1) + '枠に' + label[kind] + 'を追加しました');
}
function canSwap(from, to) {
  if (!editing || from < 0 || to < 0 || from >= editing.slots.length || to >= editing.slots.length)
    return false;
  return !editing.slots.slice(Math.min(from, to), Math.max(from, to) + 1).some((s) => lockedSlot(s.id));
}
function dropCandidate(y, from) {
  const els = drag?.live ? $$('.schedule tbody tr[data-slot-id]') : $$('.slot');
  if (!els.length) return null;
  // Ignore folded rows for hit testing, retaining their actual program indices.
  const visible = els.map((el, i) => ({ el, i })).filter((x) => x.el.getClientRects().length > 0);
  if (!visible.length) return null;
  const first = visible[0].el.getBoundingClientRect(),
    last = visible.at(-1).el.getBoundingClientRect();
  if (y < first.top - 60 || y > last.bottom + 60) return null;
  let target = visible.find((x) => {
    const r = x.el.getBoundingClientRect();
    return y < r.top + r.height / 2;
  });
  let boundary = target ? target.i : visible.at(-1).i + 1;
  let to = boundary > from ? boundary - 1 : boundary;
  to = Math.max(0, Math.min(els.length - 1, to));
  if (to === from || !(drag?.live ? canLiveSwap(drag.event, from, to) : canSwap(from, to))) return null;
  return { index: to, marker: target ? target.el : visible.at(-1).el, after: !target };
}
function clearMarkers() {
  $$('.slot.drag-before,.slot.drag-after,.schedule tr.drag-before,.schedule tr.drag-after').forEach((el) =>
    el.classList.remove('drag-before', 'drag-after'),
  );
}
function refreshMarker() {
  if (!drag?.started) return;
  clearMarkers();
  drag.candidate = dropCandidate(drag.y, drag.from);
  if (drag.candidate)
    drag.candidate.marker.classList.add(drag.candidate.after ? 'drag-after' : 'drag-before');
}
function dragFrame() {
  if (!drag?.started) return;
  const edge = 70,
    h = window.innerHeight;
  let amount = 0;
  if (drag.y < edge) amount = -Math.ceil((edge - drag.y) / 5);
  else if (drag.y > h - edge) amount = Math.ceil((drag.y - (h - edge)) / 5);
  if (amount) {
    window.scrollBy(0, Math.max(-28, Math.min(28, amount)));
    refreshMarker();
  }
  drag.frame = requestAnimationFrame(dragFrame);
}
function startDrag(ev) {
  if (drag || busy || ev.button !== 0 || !ev.isPrimary) return;
  const handle = ev.target.closest('.drag-handle,.live-drag');
  if (!handle || handle.disabled) return;
  const live = handle.classList.contains('live-drag'),
    event = selected();
  if ((!live && !editing) || (live && (!event || !online || !csrf))) return;
  closeInsertMenus();
  const row = handle.closest(live ? 'tr' : '.slot'),
    from = (live ? $$('.schedule tbody tr[data-slot-id]') : $$('.slot')).indexOf(row);
  if (from < 0 || (live ? liveLocked(event, row.dataset.slotId) : lockedSlot(row.dataset.id))) return;
  ev.preventDefault();
  drag = {
    live,
    event,
    pointer: ev.pointerId,
    handle,
    row,
    from,
    x: ev.clientX,
    y: ev.clientY,
    startX: ev.clientX,
    startY: ev.clientY,
    started: false,
    candidate: null,
    frame: 0,
  };
  try {
    handle.setPointerCapture(ev.pointerId);
  } catch {}
}
function moveDrag(ev) {
  if (!drag || ev.pointerId !== drag.pointer) return;
  drag.x = ev.clientX;
  drag.y = ev.clientY;
  if (!drag.started && Math.hypot(drag.x - drag.startX, drag.y - drag.startY) >= 7) {
    drag.started = true;
    drag.row.classList.add('dragging');
    document.body.classList.add('sorting');
    drag.frame = requestAnimationFrame(dragFrame);
  }
  if (drag.started) {
    ev.preventDefault();
    refreshMarker();
  }
}
function finishDrag(commit, ev = null) {
  if (!drag || (ev && ev.pointerId !== drag.pointer)) return;
  let state = drag;
  if (ev && commit) {
    state.y = ev.clientY;
    refreshMarker();
  }
  drag = null;
  cancelAnimationFrame(state.frame);
  clearMarkers();
  state.row.classList.remove('dragging');
  document.body.classList.remove('sorting');
  try {
    if (state.handle.hasPointerCapture(state.pointer)) state.handle.releasePointerCapture(state.pointer);
  } catch {}
  if (!commit || !state.started || !state.candidate) return;
  const to = state.candidate.index;
  if (state.live) return liveMove(state.event, state.from, to);
  if (!editing) return;
  if (!canSwap(state.from, to)) {
    toast('進行中・実績確定済みの演目は移動できません');
    return;
  }
  syncEditor();
  const [item] = editing.slots.splice(state.from, 1);
  editing.slots.splice(to, 0, item);
  renderEditor();
  syncEditor();
  editorPlan();
  const moved = $$('.slot')
    .find((el) => el.dataset.id === item.id)
    ?.querySelector('.drag-handle');
  moved?.focus({ preventScroll: true });
  toast('順番を変更しました。サーバーに保存すると参加者にも反映されます。');
}
document.addEventListener('pointerdown', startDrag);
document.addEventListener('pointermove', moveDrag, { passive: false });
document.addEventListener('pointerup', (ev) => finishDrag(true, ev));
document.addEventListener('pointercancel', (ev) => finishDrag(false, ev));
document.addEventListener('lostpointercapture', (ev) => finishDrag(false, ev));
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape') {
    if (drag) {
      finishDrag(false);
      ev.preventDefault();
    } else closeInsertMenus();
  }
});
window.addEventListener('blur', () => finishDrag(false));
function editorPlan() {
  let sum = 0,
    t = editing.start;
  $$('.slot').forEach((el, i) => {
    let s = editing.slots[i],
      end = t + s.duration * 1000;
    el.dataset.kind = colorKind(s.kind);
    $('.slotplan', el).textContent = Number.isFinite(t) ? clock(t) + '〜' + clock(end) : '時刻未定';
    sum += s.duration * 1000;
    t = end;
  });
  $('#capacity').textContent =
    '合計 ' + ntime(sum) + ' ｜ 予定余裕 ' + signedTime(editing.end - editing.start - sum);
}
function doneEditing() {
  finishDrag(false);
  const d = get(DRAFT, {});
  delete d[draftKey()];
  put(DRAFT, d);
  editing = null;
  validationShown = false;
  $('#app').oninput = null;
}
async function mutate(action, extra = {}, e = selected()) {
  if (busy) return toast('前の操作を反映中です。少し待ってください');
  if (!online && action !== 'create') return toast('通信断中です。サーバーに接続してから操作してください');
  if (!csrf) return toast('管理ログインが必要です');
  busy = true;
  mutationSerial++;
  toast('操作を反映中…');
  try {
    let d = await api({ action, id: e?.id, rev: e?.rev, ...extra });
    if (action === 'save' || action === 'create' || (action === 'import' && editing)) doneEditing();
    setData(d);
    toast(d.snapshotError || '更新しました');
    return true;
  } catch (x) {
    if (!x.status) connect(false);
    toast(x.message);
    if (x.status === 409) {
      try {
        let d = await api();
        if (editing) {
          events = d.events;
          csrf = d.csrf;
          toast('他の端末で更新されました。編集画面を閉じ、再度開いて下書きと比較してください');
        } else setData(d);
      } catch {}
    }
  } finally {
    busy = false;
  }
}
function exportFile(name, value, type) {
  let b = new Blob([value], { type });
  let u = URL.createObjectURL(b),
    a = document.createElement('a');
  a.href = u;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(u), 1000);
}
function exportJSON(e) {
  let { viewToken, ...d } = e;
  exportFile(
    'eventflow-backup.json',
    JSON.stringify({ format: 'eventflow/v1', event: d }, null, 2),
    'application/json',
  );
}
function csv(e) {
  let q = (v) => {
    let s = String(v ?? '');
    if (typeof v === 'string' && /^[\s\u0000-\u001f\u200b-\u200f\ufeff=+@＝＋－＠-]/u.test(s)) s = "'" + s;
    return '"' + s.replaceAll('"', '""') + '"';
  };
  let rows = [
    ['区分', '演目', '演者', '予定秒', '実績秒', '差分秒', '開始JST', '終了JST', '状態'],
    ...e.logs.map((l) => [
      label[l.kind],
      l.title,
      l.performer,
      l.planned,
      l.actual,
      l.actual - l.planned,
      clock(l.start, true),
      clock(l.end, true),
      l.skipped ? 'スキップ' : '完了',
    ]),
  ];
  exportFile(
    'eventflow-results.csv',
    '\ufeff' + rows.map((r) => r.map(q).join(',')).join('\r\n'),
    'text/csv;charset=utf-8',
  );
}
function shareURL(e, mode = false) {
  let url = new URL('view.html', location.href);
  url.hash = new URLSearchParams({ id: e.id, token: e.viewToken, ...(mode ? { stage: '1' } : {}) });
  return url.href;
}
function drawShareQR(canvas, url) {
  if (typeof qrcode !== 'function') throw Error('QRライブラリが読み込めません');
  const qr = qrcode(0, 'M');
  qr.addData(url, 'Byte');
  qr.make();
  const modules = qr.getModuleCount(),
    quiet = 4,
    scale = 12,
    size = (modules + quiet * 2) * scale;
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, size, size);
  ctx.fillStyle = '#000';
  for (let y = 0; y < modules; y++)
    for (let x = 0; x < modules; x++)
      if (qr.isDark(y, x)) ctx.fillRect((x + quiet) * scale, (y + quiet) * scale, scale, scale);
}
function exportQR(canvas) {
  canvas.toBlob((blob) => {
    if (!blob) return toast('QRコードの保存に失敗しました');
    const u = URL.createObjectURL(blob),
      a = document.createElement('a');
    a.href = u;
    a.download = 'EventFlow-参加者QR.png';
    a.click();
    setTimeout(() => URL.revokeObjectURL(u), 30000);
  }, 'image/png');
}
async function printQR(canvas, e) {
  $('.qr-printsheet')?.remove();
  const sheet = document.createElement('section');
  sheet.className = 'qr-printsheet';
  const title = document.createElement('h1');
  title.textContent = e.name;
  const sub = document.createElement('p');
  sub.textContent = '参加者向けタイムテーブル・QRコードを読み取ってください。';
  const img = document.createElement('img');
  img.alt = '参加者URLのQRコード';
  img.src = canvas.toDataURL('image/png');
  sheet.append(title, sub, img);
  const note = document.createElement('p');
  note.textContent = '共有リンクを再発行した場合、このQRコードは使えなくなります。';
  sheet.append(note);
  document.body.append(sheet);
  try {
    await img.decode();
  } catch {}
  document.body.classList.add('print-share-qr');
  const cleanup = () => {
    document.body.classList.remove('print-share-qr');
    sheet.remove();
  };
  window.addEventListener('afterprint', cleanup, { once: true });
  window.print();
}
function refreshShareDialog() {
  const d = $('dialog.share-dialog[open]');
  if (!d) return;
  const e = signed ? events.find((x) => x.id === d.dataset.eventId) : null;
  if (!e || !e.viewToken) {
    d.close();
    d.remove();
    return;
  }
  if ($('.shareurl a', d)?.href !== shareURL(e)) {
    d.close();
    d.remove();
    share(e);
    toast('共有リンクが更新されました。最新のQRコードを表示しています。');
  }
}
function share(e) {
  if (!e.viewToken) return toast('サーバーに再接続してください');
  const previous = $('dialog.share-dialog');
  if (previous) {
    if (previous.open) previous.close();
    previous.remove();
  }
  const url = shareURL(e),
    d = document.createElement('dialog');
  d.className = 'share-dialog';
  d.dataset.eventId = e.id;
  d.innerHTML =
    '<h2>参加者への共有</h2><p>閲覧専用URLまたはQRコードを参加者に配布してください。リンクを知る方は閲覧できます。</p><p class="shareurl"><a target="_blank" rel="noopener noreferrer" href="' +
    esc(url) +
    '">' +
    esc(url) +
    '</a></p><div class="qr-panel"><canvas id="shareqr" role="img" aria-label="参加者URLのQRコード"></canvas><p id="qrerror" class="error" hidden></p></div><p class="muted qr-note">共有リンク再発行後は、以前のURLとQRコードが無効になります。</p><div class="row qr-actions"><button id="copylink" class="primary">URLコピー</button><button id="saveqr">QR保存（PNG）</button><button id="printqr">QR印刷</button></div><div class="row share-danger">' +
    (role === 'master' ? '<button id="rotate" class="danger">共有リンク無効化・再発行</button>' : '') +
    '<button id="close">閉じる</button></div>';
  document.body.appendChild(d);
  d.showModal();
  const canvas = $('#shareqr', d);
  try {
    drawShareQR(canvas, url);
  } catch (x) {
    canvas.hidden = true;
    $('#qrerror', d).hidden = false;
    $('#qrerror', d).textContent = x.message;
    $('#saveqr', d).disabled = $('#printqr', d).disabled = true;
  }
  $('#copylink', d).onclick = async () => {
    try {
      await navigator.clipboard.writeText(url);
      toast('コピーしました');
    } catch {
      toast('URLを長押し／選択してコピーしてください');
    }
  };
  $('#saveqr', d).onclick = () => exportQR(canvas);
  $('#printqr', d).onclick = () => printQR(canvas, e);
  if ($('#rotate', d))
    $('#rotate', d).onclick = async () => {
      if (!confirm('今までの共有URLとQRコードを無効にして再発行しますか？')) return;
      d.close();
      d.remove();
      const ok = await mutate('rotate', {}, e);
      if (ok) {
        const fresh = events.find((x) => x.id === e.id);
        if (fresh) share(fresh);
      }
    };
  $('#close', d).onclick = () => d.close();
  d.onclose = () => d.remove();
}

function accountDialog(title, html) {
  closeAccountDialogs();
  const d = document.createElement('dialog');
  d.className = 'account-dialog';
  d.innerHTML =
    '<h2>' +
    esc(title) +
    '</h2>' +
    html +
    '<p class="error" data-account-error></p><div class="row"><button type="button" data-close-account>閉じる</button></div>';
  document.body.append(d);
  d.showModal();
  $('[data-close-account]', d).onclick = () => d.close();
  d.onclose = () => d.remove();
  return d;
}
async function accountAction(d, body) {
  if (role !== 'master' || !csrf || !online || busy) return null;
  busy = true;
  mutationSerial++;
  try {
    const x = await api(body);
    setData(x);
    return x;
  } catch (e) {
    if (e.status === 401 && e.message === 'ログインしてください') {
      setData({ auth: false, setup: false });
      toast(e.message);
    } else if (d?.isConnected) $('[data-account-error]', d).textContent = e.message;
    else toast(e.message);
    return null;
  } finally {
    busy = false;
  }
}
function issuedDialog(title, message, credential) {
  let d = accountDialog(
    title,
    '<p>' +
      esc(message) +
      '</p><textarea readonly rows="4" id="issuedSecret" aria-label="今回限りの発行情報"></textarea><div class="row"><button id="copySecret" type="button">コピー</button></div><p class="muted">閉じると再表示できません。安全な場所に保存してください。</p>',
  );
  const field = $('#issuedSecret', d);
  field.value = credential;
  $('#copySecret', d).onclick = async () => {
    try {
      await navigator.clipboard.writeText(field.value);
      toast('コピーしました');
    } catch {
      field.select();
      toast('選択した値をコピーしてください');
    }
  };
  d.addEventListener('close', () => {
    field.value = '';
  });
  d.addEventListener('cancel', () => {
    field.value = '';
  });
}
function securityDialog() {
  if (role !== 'master' || !csrf) return;
  const d = accountDialog(
    'マスター管理者のセキュリティ',
    '<h3>パスワード変更</h3><form id="changePassword" method="post"><label>現在のパスワード<input name="currentPassword" type="password" required autocomplete="current-password"></label><label>新しいパスワード（15文字以上）<input name="newPassword" type="password" minlength="15" maxlength="128" required autocomplete="new-password"></label><label>新しいパスワード（確認）<input name="confirmPassword" type="password" minlength="15" maxlength="128" required autocomplete="new-password"></label><p class="muted">変更すると全マスター端末のログインと既存の復旧コードが失効します。コホストは影響を受けません。</p><button class="primary">変更する</button></form><h3>忘失時の復旧コード</h3><p class="muted">' +
      (recoveryConfigured
        ? '有効なコード発行済み。再発行で旧コードは失効します。'
        : '未発行です。パスワード紛失前に発行してください。') +
      '</p><form id="issueRecovery" method="post"><label>現在のパスワード<input name="currentPassword" type="password" required autocomplete="current-password"></label><button type="submit">復旧コード発行・再発行</button></form>',
  );
  $('#changePassword', d).onsubmit = async (ev) => {
    ev.preventDefault();
    let f = Object.fromEntries(new FormData(ev.target));
    if (f.newPassword !== f.confirmPassword) {
      $('[data-account-error]', d).textContent = '新しいパスワードが一致しません';
      return;
    }
    if (!confirm('変更後、すべてのマスターセッションと旧復旧コードが失効します。実行しますか？')) return;
    const x = await accountAction(d, { action: 'master_password_change', ...f });
    if (x) {
      closeAccountDialogs();
      toast('変更しました。新しいパスワードでログインし、復旧コードを再発行してください。');
    }
  };
  $('#issueRecovery', d).onsubmit = async (ev) => {
    ev.preventDefault();
    if (!confirm('新規復旧コードを発行します。旧コードは無効になります。続けますか？')) return;
    let f = Object.fromEntries(new FormData(ev.target));
    const x = await accountAction(d, { action: 'recovery_issue', ...f });
    if (x?.recoveryCode)
      issuedDialog('復旧コード発行', 'パスワードを忘れたときに一度だけ使用できます。', x.recoveryCode);
  };
}
function cohostDialog(eventId) {
  if (role !== 'master' || !csrf) return;
  const e = events.find((x) => x.id === eventId);
  if (!e) return;
  const list = cohosts.filter((x) => x.eventId === eventId);
  const d = accountDialog(
    'コホスト管理｜' + e.name,
    '<p class="muted">このイベントに限り編集・進行・記録の操作を許可します。他イベント、マスター設定、イベント削除・複製、共有URLの再発行は許可しません。</p><form id="cohostCreate" method="post"><label>表示名<input required name="label" maxlength="120" placeholder="共同管理者"></label><button class="primary" type="submit">ID・パスワード発行</button></form><h3>登録済みコホスト</h3><div id="cohostList">' +
      (list.length
        ? list
            .map(
              (c) =>
                '<article class="account-row" data-cohost="' +
                esc(c.id) +
                '"><p><strong>' +
                esc(c.id) +
                '</strong>　' +
                (c.active ? '有効' : '停止中') +
                '</p><label>表示名<input maxlength="120" name="label" value="' +
                esc(c.label) +
                '"></label><div class="row"><button data-account-action="rename">名前変更</button><button data-account-action="rotate">パスワード再発行</button><button data-account-action="manual">任意のパスワードに変更</button><button data-account-action="active">' +
                (c.active ? '停止' : '再有効化') +
                '</button><button data-account-action="delete" class="danger">削除</button></div></article>',
            )
            .join('')
        : '<p class="muted">未登録です。</p>') +
      '</div>',
  );
  const showCredential = (x) => {
    if (x?.issuedCredential)
      issuedDialog(
        'コホスト認証情報',
        '担当者へ安全な手段で共有してください。',
        'ログインID: ' + x.issuedCredential.id + '\nパスワード: ' + x.issuedCredential.password,
      );
  };
  $('#cohostCreate', d).onsubmit = async (ev) => {
    ev.preventDefault();
    const f = new FormData(ev.target);
    const x = await accountAction(d, { action: 'cohost_create', eventId, label: f.get('label') });
    showCredential(x);
  };
  $('#cohostList', d).onclick = async (ev) => {
    const b = ev.target.closest('[data-account-action]');
    if (!b) return;
    const row = b.closest('[data-cohost]'),
      cid = row.dataset.cohost,
      c = cohosts.find((x) => x.id === cid);
    if (!c) return;
    let body = { cohostId: cid };
    const cmd = b.dataset.accountAction;
    if (cmd === 'rename')
      Object.assign(body, { action: 'cohost_update', label: $('[name=label]', row).value });
    if (cmd === 'rotate') {
      if (!confirm('旧パスワードとこのコホストの全セッションを失効させ、再発行しますか？')) return;
      body.action = 'cohost_rotate';
    }
    if (cmd === 'manual') {
      const dlg = accountDialog(
        'コホストのパスワード変更',
        '<p>対象：' +
          esc(cid) +
          '</p><form id="cohostManual" method="post"><label>新しいパスワード<input type="password" name="newPassword" required minlength="15" maxlength="128" autocomplete="new-password"></label><label>新しいパスワード（確認）<input type="password" name="confirmPassword" required minlength="15" maxlength="128" autocomplete="new-password"></label><button class="primary">変更する</button></form>',
      );
      $('#cohostManual', dlg).onsubmit = async (e2) => {
        e2.preventDefault();
        let f = Object.fromEntries(new FormData(e2.target));
        if (f.newPassword !== f.confirmPassword) {
          $('[data-account-error]', dlg).textContent = '新しいパスワードが一致しません';
          return;
        }
        if (!confirm('旧パスワードと全セッションを失効させます。続けますか？')) return;
        showCredential(await accountAction(dlg, { action: 'cohost_rotate', cohostId: cid, ...f }));
      };
      return;
    }
    if (cmd === 'active') {
      if (
        !confirm(
          c.active
            ? 'このコホストを停止し、全セッションを失効させますか？'
            : 'このコホストを再有効化しますか？',
        )
      )
        return;
      Object.assign(body, { action: 'cohost_active', active: !c.active });
    }
    if (cmd === 'delete') {
      if (!confirm('このコホストを削除し、全セッションを失効させますか？')) return;
      body.action = 'cohost_delete';
    }
    if (!body.action) return;
    const x = await accountAction(d, body);
    if (!x) return;
    if (x.issuedCredential) showCredential(x);
    else cohostDialog(eventId);
  };
}
function inspectBackup(d) {
  if (!d || d.format !== 'eventflow/v1' || !d.event || typeof d.event !== 'object' || Array.isArray(d.event))
    throw Error('バックアップ形式が不正です（eventflow/v1）');
  const e = structuredClone(d.event);
  if (!Array.isArray(e.slots) || e.slots.length > 300) throw Error('演目リストが不正です（最大300件）');
  if (e.logs !== undefined && !Array.isArray(e.logs)) throw Error('実績データの形式が不正です');
  const ids = new Set();
  let fixed = 0,
    invalid = false;
  if (typeof e.name !== 'string') throw Error('イベント名の形式が不正です');
  if (!e.name.trim() || e.name.trim().length > 120) invalid = true;
  if (
    !Number.isFinite(e.start) ||
    !Number.isFinite(e.end) ||
    e.start < 0 ||
    e.end > 4102444800000 ||
    e.end <= e.start ||
    e.end - e.start > 7 * 86400000
  )
    invalid = true;
  e.slots.forEach((s, i) => {
    const tag = '第' + (i + 1) + '行：';
    if (!s || typeof s !== 'object' || !Object.prototype.hasOwnProperty.call(label, s.kind))
      throw Error(tag + '区分が不正です');
    if (typeof s.title !== 'string' || typeof s.performer !== 'string')
      throw Error(tag + '演目／演者の形式が不正です');
    if (typeof s.id !== 'string' || !/^[a-f0-9]{24,64}$/.test(s.id) || ids.has(s.id))
      throw Error(tag + '演目IDが不正または重複しています');
    ids.add(s.id);
    if (!s.title.trim()) {
      if (s.kind !== 'music' || s.performer.trim()) {
        s.title = label[s.kind];
        fixed++;
      } else invalid = true;
    }
    if (
      s.title.trim().length > 120 ||
      s.performer.trim().length > 120 ||
      !Number.isInteger(s.duration) ||
      s.duration < 1 ||
      s.duration > 43200
    )
      invalid = true;
  });
  return { e, fixed, invalid };
}
function openImportEditor(e) {
  // Import as a NEW event, not an update of the backup's original event.
  const { id, rev, viewToken, phase, run, finishedAt, ...d } = e;
  editing = { ...d, importPending: true };
  editing.start = Number.isFinite(d.start) ? d.start : null;
  editing.end = Number.isFinite(d.end) ? d.end : null;
  renderEditor();
  syncEditor();
  validateEditor(false);
  toast('未入力の欄を修正して保存してください。元のJSONは変更していません。');
}
document.addEventListener('input', (ev) => {
  if (!['liveMins', 'liveSecs'].includes(ev.target.name)) return;
  const e = selected(),
    row = ev.target.closest('tr[data-slot-id]'),
    sid = row?.dataset.slotId,
    s = e?.slots.find((x) => x.id === sid);
  if (!s) return;
  const key = liveKey(e, sid),
    old = liveDrafts.get(key);
  liveDrafts.set(key, {
    mins: $('[name=liveMins]', row).value,
    secs: $('[name=liveSecs]', row).value,
    base: old?.base ?? liveTotal(e, s),
  });
});
document.addEventListener('change', async (ev) => {
  if (ev.target.id === 'eventselect') {
    current = ev.target.value;
    put(SELECT, current);
    render();
  }
  if (ev.target.id === 'myturn') {
    selectedSlot = ev.target.value;
    tick();
  }
  if (ev.target.id === 'importfile') {
    let file = ev.target.files?.[0];
    if (!file) return;
    ev.target.value = '';
    if (file.size > 2e6) return toast('2MB以内のJSONを選択してください');
    try {
      let raw = (await file.text()).replace(/^\uFEFF/, '');
      let d = JSON.parse(raw),
        { e, fixed, invalid } = inspectBackup(d);
      let note = fixed ? '空欄の演目名を' + fixed + '件自動補完しました。\n' : '';
      if (invalid) {
        if (
          confirm(
            note +
              '入力不足があります。新しいイベントの下書きとして開き、修正してから復元しますか？ 既存イベントは変更しません。',
          )
        )
          openImportEditor(e);
      } else if (
        confirm(
          note + '別イベントとして復元します。進行中タイマーは待機に戻り、確定実績は復元します。続けますか？',
        )
      )
        await mutate('import', { event: e });
    } catch (x) {
      toast(x.message);
    }
  }
});
document.addEventListener('click', async (ev) => {
  if (!ev.target.closest('.insert-point')) closeInsertMenus();
  let b = ev.target.closest('[data-cmd]');
  if (!b) return;
  let c = b.dataset.cmd,
    e = selected(),
    i = Number(b.dataset.index);
  if (c === 'viewretry' && V) {
    clearTimeout(autoPoll);
    await viewerPoll();
    return;
  }
  if (c === 'retry') {
    retryAt = 0;
    await poll();
    return;
  }

  if (c === 'togglecompleted' && e) {
    const state = completedView(e);
    state.expanded = !state.expanded;
    render();
    $('[data-cmd=togglecompleted]')?.focus({ preventScroll: true });
    return;
  }
  if (c === 'stage') {
    stage = !stage;
    render();
    window.scrollTo(0, 0);
    return;
  }
  if (c === 'full') {
    if (document.fullscreenElement) document.exitFullscreen();
    else
      document.documentElement.requestFullscreen?.().catch(() => toast('全画面は端末設定をご確認ください'));
    return;
  }
  if (V) return;
  if (c === 'security') return securityDialog();
  if (c === 'cohosts') return cohostDialog(e?.id);
  if (role !== 'master' && ['new', 'import', 'clone', 'delete'].includes(c))
    return toast('マスター管理者専用の操作です');
  if (c === 'new') return newEditor(null);
  if (c === 'edit') return newEditor(e);
  if (c === 'cancel') {
    if (confirm('管理画面へ戻りますか？ このタブでログイン中は下書きが残ります。')) {
      syncEditor();
      editing = null;
      validationShown = false;
      $('#app').oninput = null;
      render();
    }
    return;
  }
  if (c === 'insertmenu') {
    if (!canInsertAt(i)) return toast('この位置には追加できません');
    const point = b.closest('.insert-point'),
      menu = $('.insert-menu', point),
      wasOpen = !menu.hidden;
    closeInsertMenus(point);
    menu.hidden = wasOpen;
    b.setAttribute('aria-expanded', String(!wasOpen));
    if (!wasOpen) menu.querySelector('button')?.focus({ preventScroll: true });
    return;
  }
  if (c === 'insert') return insertSlot(i, b.dataset.kind);
  if (c === 'add') return insertSlot(editing.slots.length, b.dataset.kind);
  if (['remove', 'up', 'down'].includes(c)) {
    syncEditor();
    let a = editing.slots;
    if (c === 'remove') {
      if (lockedSlot(a[i]?.id)) return toast('進行中・実績確定済みの演目は削除できません');
      if (!confirm('この演目を削除しますか？')) return;
      a.splice(i, 1);
    } else {
      let j = i + (c === 'up' ? -1 : 1);
      if (canSwap(i, j)) [a[i], a[j]] = [a[j], a[i]];
      else return toast('進行中・実績確定済みの演目は移動できません');
    }
    renderEditor();
    syncEditor();
    return;
  }
  if (c === 'save' || c === 'draftjson') {
    syncEditor();
    if (c === 'draftjson') return exportJSON(editing);
    if (!online || !csrf) return toast('下書きは保存済み。再接続・ログイン後に保存してください');
    if (!validateEditor(true)) return;
    applyOptionalTitles();
    if (
      e?.planSlots &&
      editing.id === e.id &&
      JSON.stringify(e.slots.map((s) => [s.id, s.duration])) !==
        JSON.stringify(editing.slots.map((s) => [s.id, s.duration])) &&
      !confirm('順番・持ち時間の編集により予定時刻の計画基準も再設定します。進めますか？')
    )
      return;
    return mutate(
      editing.importPending ? 'import' : editing.id ? 'save' : 'create',
      { event: editing },
      editing.id ? editing : null,
    );
  }
  if (c === 'import') return $('#importfile').click();
  if (c === 'json') return exportJSON(e);
  if (c === 'csv') return csv(e);
  if (c === 'print') return window.print();
  if (c === 'share') return share(e);
  if (c === 'openstage') {
    if (e.viewToken) window.open(shareURL(e, true), '_blank', 'noopener,noreferrer');
    else toast('接続が必要です');
    return;
  }
  if (c === 'logout') {
    if (
      role === 'master' &&
      Object.keys(get(DRAFT, {})).length &&
      !confirm('ログアウトすると、このタブの未保存の下書きが消えます。続けますか？')
    )
      return;
    if (!csrf) {
      setData({ auth: false });
      return;
    }
    if (busy) return toast('操作を反映中です。少し待ってからログアウトしてください。');
    busy = true;
    mutationSerial++;
    try {
      const d = await api({ action: 'logout' });
      setData(d);
    } catch (x) {
      if (x.status === 401) setData({ auth: false });
      else toast('ログアウトを確認できません。通信を確認してもう一度お試しください。');
    } finally {
      busy = false;
    }
    return;
  }
  if (c === 'finish') {
    if (busy || Date.now() < finishGuardUntil) return toast('直前の終了操作を反映中です。少し待ってください');
    if (!e?.run) return toast('計測中の演目がありません');
    const a = active(e),
      next = pending(e).find((s) => s.id !== e.run.id);
    const message =
      '「' +
      a.title +
      '」を終了し、実績を記録します。\n' +
      (next ? '次の「' + next.title + '」を直ちに開始します。' : 'イベントを終了します。') +
      '\n続けますか？';
    if (!confirm(message)) return;
    finishGuardUntil = Date.now() + 1500;
    armAudio();
    lastAudio = '';
    return mutate('finish_next', { runId: e.run.id }, e);
  }
  if (['liveset', 'liveminus', 'liveplus', 'liveup', 'livedown'].includes(c)) {
    const row = b.closest('tr[data-slot-id]'),
      sid = row?.dataset.slotId,
      s = e?.slots.find((x) => x.id === sid);
    if (!s || busy) return;
    if (c === 'liveup' || c === 'livedown') {
      const i = e.slots.indexOf(s);
      return liveMove(e, i, i + (c === 'liveup' ? -1 : 1));
    }
    if (e.phase === 'done' || e.logs.some((l) => l.id === sid)) return toast('終了済みの枠は変更できません');
    const key = liveKey(e, sid),
      draft = liveDrafts.get(key),
      extra = { slotId: sid };
    if (c === 'liveset') {
      const m = $('[name=liveMins]', row),
        sec = $('[name=liveSecs]', row);
      const mm = Number(m.value),
        ss = Number(sec.value),
        total = mm * 60 + ss;
      if (
        !m.value ||
        !sec.value ||
        !Number.isInteger(mm) ||
        !Number.isInteger(ss) ||
        mm < 0 ||
        mm > 720 ||
        ss < 0 ||
        ss > 59 ||
        total < 1 ||
        total > 43200
      )
        return toast('分・秒を入力してください（1秒〜720分）');
      if (
        draft &&
        draft.base !== liveTotal(e, s) &&
        !confirm('他の操作で持ち時間が変更されました。入力値で更新しますか？')
      )
        return;
      extra.seconds = total;
    } else {
      if (draft && !confirm('入力中の値を破棄し、現在の持ち時間から15秒調整しますか？')) return;
      extra.delta = c === 'liveplus' ? 15 : -15;
    }
    const old = liveDrafts.get(key);
    liveDrafts.delete(key);
    const success = await mutate('live_duration', extra, e);
    if (!success && old) {
      liveDrafts.set(key, old);
      if (selected()?.id === e.id) render();
    }
    return;
  }
  if (c === 'start' || c === 'resume') {
    armAudio();
    lastAudio = '';
  }
  if (c === 'adjust') return mutate(c, { seconds: Number(b.dataset.sec) });
  if (c === 'customadjust') {
    let v = prompt('追加秒数（減らす場合はマイナス）', '60');
    if (v !== null && Number.isInteger(+v) && Math.abs(+v) <= 3600) return mutate('adjust', { seconds: +v });
    return;
  }
  let confirmations = {
    delete: '「' + e?.name + '」のイベントと実績を削除します。この操作は元に戻せません。続けますか？',
    skip:
      '「' + (active(e)?.title || '') + '」をスキップします。次の枠は自動開始されず待機します。続けますか？',
    reset:
      '「' +
      e?.name +
      '」だけの進行・全実績をリセットします。順番・持ち時間は当初の登録予定に戻ります。イベント設定・共有URL・認証情報・他イベントは保持されます。続けますか？',
    end: 'イベントを終了しますか？',
    clone: '別イベントとして複製しますか？',
  };
  if (confirmations[c] && !confirm(confirmations[c])) return;
  if (c === 'reset' && !confirm('最終確認：このイベントの全実績が消去されます。本当にリセットしますか？'))
    return;
  if (c === 'reset_current') {
    if (!e?.run) return toast('現在進行中の枠がありません');
    if (
      !confirm(
        '「' +
          (active(e)?.title || '') +
          '」の計測時間だけをリセットし、待機に戻します。過去の実績・持ち時間・順番・設定・他イベントは保持します。続けますか？',
      )
    )
      return;
    if (await mutate(c, { runId: e.run.id }, e)) {
      liveDrafts.delete(liveKey(e, e.run.id));
      lastAudio = '';
      render();
    }
    return;
  }
  if (c === 'reset') {
    if (await mutate(c, {}, e)) {
      for (const k of liveDrafts.keys()) if (k.startsWith(e.id + ':')) liveDrafts.delete(k);
      lastAudio = '';
      render();
    }
    return;
  }
  return mutate(c);
});
document.addEventListener('fullscreenchange', () => {
  const b = $('[data-cmd=full]');
  if (b) b.textContent = document.fullscreenElement ? '全画面解除' : '全画面';
});
async function init() {
  if (!window.isSecureContext) {
    $('#app').innerHTML =
      '<section class="card auth"><h1>HTTPSで開いてください</h1><p>安全な接続を確認するまでデータを取得しません。</p></section>';
    return;
  }
  if (V) {
    stage = query.get('stage') === '1';
    document.addEventListener('visibilitychange', () => {
      clearTimeout(autoPoll);
      if (!document.hidden) viewerPoll();
    });
    // Slightly spread simultaneous QR-code arrivals as well as subsequent polls.
    scheduleViewer(Math.random() * 1500);
    setInterval(tick, 250);
    return;
  }
  try {
    localStorage.removeItem(CACHE);
  } catch {}
  try {
    setData(await api());
  } catch (e) {
    connect(false);
    serverConfirmed = false;
    renderUnavailable(e.message);
    retryAt = Date.now() + 10000;
  }
  autoPoll = setInterval(poll, 3000);
  setInterval(tick, 250);
}
init();
