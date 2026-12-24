/* ============ Supabase 동기화 어댑터 (family-dashboard-next) ============
   기존 앱은 상태 전체(state)를 한 덩어리로 GitHub 에 덮어썼다.
   이 어댑터는 같은 state 객체를 받아서, 마지막으로 맞춘 시점(snap)과 비교해
   바뀐 행만 Supabase family_ 테이블에 넣고/고치고/지운다.
   - 로그인: Supabase Auth (이메일 + 비밀번호). 세션은 이 브라우저에 유지된다.
   - 권한: 서버의 RLS 가 판단한다. 이 파일에는 공개 키만 쓴다. */
(function () {
  'use strict';

  var cfg = window.FAM_SUPA_CONFIG || {};
  var K_STATE = 'fdn.state', K_AT = 'fdn.localAt', K_SYNC = 'fdn.syncedAt', K_SNAP = 'fdn.snap';
  var MEMBERS = ['mom', 'dad', 'kid'];
  var TABLES = ['family_todos', 'family_routine_items', 'family_routine_checks', 'family_messages',
    'family_status', 'family_events', 'family_ddays', 'family_ach_records', 'family_hidden', 'family_settings'];
  /* UPDATE 권한이 없는 테이블: 바뀐 행은 지우고 다시 넣는다 */
  var INSERT_ONLY = { family_messages: 1, family_routine_checks: 1 };
  /* 행을 지우지 않는 테이블 */
  var NO_DELETE = { family_status: 1, family_settings: 1 };
  var CONFLICT = {
    family_todos: 'id', family_routine_items: 'id', family_status: 'member_key', family_events: 'id',
    family_ddays: 'id', family_ach_records: 'id', family_hidden: 'kind,ref', family_settings: 'key'
  };

  var client = null, member = null, snap = null;
  /* 올리기가 시작될 때마다 1 늘어난다. 받는 도중 올리기가 끼어들었는지 알아내는 데 쓴다 */
  var pushGen = 0, pushing = 0;
  var channel = null, live = false;

  function sb() {
    if (!client) {
      if (!window.supabase || !cfg.url || !cfg.key) throw new Error('Supabase 설정을 불러오지 못했습니다');
      client = window.supabase.createClient(cfg.url, cfg.key, {
        auth: { persistSession: true, autoRefreshToken: true, storageKey: 'fdn.auth' }
      });
    }
    return client;
  }
  function ls(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }
  function str(v) { return v === null || v === undefined ? '' : String(v); }
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function today() { var d = new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
  function iso(v) { var t = Date.parse(v); return isNaN(t) ? null : new Date(t).toISOString(); }
  /* 키 순서와 무관하게 같은 값이면 같은 문자열이 나오게 한다 */
  function stable(v) {
    if (v === null || typeof v !== 'object') return JSON.stringify(v === undefined ? null : v);
    if (Array.isArray(v)) return '[' + v.map(stable).join(',') + ']';
    return '{' + Object.keys(v).sort().map(function (k) { return JSON.stringify(k) + ':' + stable(v[k]); }).join(',') + '}';
  }
  function emptyMaps() { var m = {}; TABLES.forEach(function (t) { m[t] = {}; }); return m; }
  function saveSnap() { lsSet(K_SNAP, JSON.stringify(snap)); }

  /* ---------- state -> 행 ---------- */
  function toRows(S) {
    var m = emptyMaps();
    S = S || {};
    MEMBERS.forEach(function (owner) {
      ((S.todos || {})[owner] || []).forEach(function (t, i) {
        if (!t || !t.id) return;
        m.family_todos[str(t.id)] = { id: str(t.id), owner: owner, text: str(t.text), done: !!t.done, sort_order: i };
      });
    });
    var rd = /^\d{4}-\d{2}-\d{2}$/.test(str(S.routineDate)) ? S.routineDate : today();
    ['morning', 'after'].forEach(function (slot) {
      ((S.routine || {})[slot] || []).forEach(function (r, i) {
        if (!r || !r.id) return;
        m.family_routine_items[str(r.id)] = { id: str(r.id), slot: slot, text: str(r.text), sort_order: i, active: true };
        if (r.done) m.family_routine_checks[str(r.id) + '|' + rd] = { item_id: str(r.id), check_date: rd };
      });
    });
    (S.messages || []).forEach(function (x) {
      if (!x || !x.id) return;
      var row = { id: str(x.id), from_member: str(x.from), to_member: str(x.to), body: str(x.text) };
      var at = iso(x.at); if (at) row.created_at = at;
      m.family_messages[row.id] = row;
    });
    Object.keys(S.status || {}).forEach(function (k) {
      var s = S.status[k] || {};
      var row = { member_key: k, text: str(s.text), eta: str(s.eta) };
      var at = iso(s.at); if (at) row.updated_at = at;
      m.family_status[k] = row;
    });
    (S.events || []).forEach(function (e) {
      if (!e || !e.id) return;
      m.family_events[str(e.id)] = { id: str(e.id), event_date: str(e.date), event_time: str(e.time), title: str(e.title), who: str(e.who) || 'fam' };
    });
    (S.ddays || []).forEach(function (d) {
      if (!d || !d.id) return;
      m.family_ddays[str(d.id)] = { id: str(d.id), label: str(d.label), dday_date: str(d.date), emoji: str(d.emoji) };
    });
    function ach(id, r, seedEdit) {
      if (!id || !r) return;
      m.family_ach_records[str(id)] = {
        id: str(id), seed_edit: seedEdit, cat: str(r.cat), record_date: str(r.date) || null,
        name: str(r.name), value: str(r.value), sub: str(r.sub), note: str(r.note), emoji: str(r.emoji),
        year: r.year === undefined || r.year === null ? null : str(r.year),
        yk: r.yk === undefined || r.yk === null ? null : str(r.yk)
      };
    }
    (S.achRecords || []).forEach(function (r) { ach(r && r.id, r, false); });
    Object.keys(S.achEdits || {}).forEach(function (id) { ach(id, S.achEdits[id], true); });
    function hide(kind, list) {
      (list || []).forEach(function (ref) {
        ref = str(ref); if (!ref) return;
        m.family_hidden[kind + '|' + ref] = { kind: kind, ref: ref };
      });
    }
    hide('schedule', S.hidden); hide('dday', S.ddaysHidden); hide('ach', S.achHidden);
    if (typeof S.nightAuto === 'boolean') m.family_settings.nightAuto = { key: 'nightAuto', value: S.nightAuto };
    if (S.climb && typeof S.climb === 'object') m.family_settings.climb = { key: 'climb', value: S.climb };
    return m;
  }

  /* ---------- 행 -> state (base 의 나머지 키는 그대로 둔다) ---------- */
  function fromDb(db, base) {
    var S = JSON.parse(JSON.stringify(base || {}));
    var by = function (k) { return function (a, b) { return a[k] < b[k] ? -1 : a[k] > b[k] ? 1 : 0; }; };
    S.todos = { mom: [], dad: [], kid: [] };
    db.family_todos.slice().sort(by('sort_order')).forEach(function (r) {
      if (S.todos[r.owner]) S.todos[r.owner].push({ id: r.id, text: r.text, done: !!r.done });
    });
    var checked = {};
    db.family_routine_checks.forEach(function (c) { checked[c.item_id] = true; });
    S.routine = { morning: [], after: [] };
    db.family_routine_items.slice().sort(by('sort_order')).forEach(function (r) {
      if (r.active !== false && S.routine[r.slot]) S.routine[r.slot].push({ id: r.id, text: r.text, done: !!checked[r.id] });
    });
    S.routineDate = today();
    S.messages = db.family_messages.map(function (r) {
      return { id: r.id, from: r.from_member, to: r.to_member, text: r.body, at: iso(r.created_at) || r.created_at };
    }).sort(by('at'));
    S.status = {};
    db.family_status.forEach(function (r) { S.status[r.member_key] = { text: r.text, eta: r.eta, at: iso(r.updated_at) || r.updated_at }; });
    S.events = db.family_events.slice().sort(by('event_date')).map(function (r) {
      return { id: r.id, date: r.event_date, title: r.title, time: r.event_time, who: r.who };
    });
    S.ddays = db.family_ddays.slice().sort(by('dday_date')).map(function (r) {
      return { id: r.id, label: r.label, date: r.dday_date, emoji: r.emoji };
    });
    S.achRecords = []; S.achEdits = {};
    db.family_ach_records.forEach(function (r) {
      var o = { cat: r.cat, date: r.record_date || '', name: r.name, value: r.value, sub: r.sub, note: r.note, emoji: r.emoji };
      if (r.year !== null && r.year !== undefined) o.year = r.year;
      if (r.yk !== null && r.yk !== undefined) o.yk = r.yk;
      if (r.seed_edit) S.achEdits[r.id] = o;
      else { o.id = r.id; S.achRecords.push(o); }
    });
    S.hidden = []; S.ddaysHidden = []; S.achHidden = [];
    db.family_hidden.forEach(function (r) {
      if (r.kind === 'schedule') S.hidden.push(r.ref);
      else if (r.kind === 'dday') S.ddaysHidden.push(r.ref);
      else if (r.kind === 'ach') S.achHidden.push(r.ref);
    });
    db.family_settings.forEach(function (r) {
      if (r.key === 'nightAuto') S.nightAuto = r.value !== false;
      else if (r.key === 'climb' && r.value && typeof r.value === 'object') S.climb = r.value;
    });
    delete S.patRelay;
    S.v = S.v || 1;
    S.updatedAt = new Date().toISOString();
    return S;
  }

  function loadDb() {
    var c = sb(), t = today();
    var qs = TABLES.map(function (name) {
      var q = c.from(name).select('*');
      if (name === 'family_routine_checks') q = q.eq('check_date', t);
      return q.then(function (r) { if (r.error) throw new Error(name + ': ' + r.error.message); return r.data || []; });
    });
    return Promise.all(qs).then(function (res) {
      var db = {}; TABLES.forEach(function (name, i) { db[name] = res[i]; }); return db;
    });
  }

  /* ---------- 테이블 하나 맞추기 ---------- */
  /* 서버가 "안 된다"고 한 것(권한 없음, 제약 위반)은 다시 보내도 소용없으므로 거절로 처리한다.
     그 밖의 오류(네트워크 등)는 던져서 나중에 다시 시도하게 한다. */
  function isRejection(err, status) {
    var code = str(err && err.code);
    return status === 401 || status === 403 || code === '42501' || code.indexOf('23') === 0 || code.indexOf('22') === 0;
  }
  function run(q) {
    return q.then(function (r) {
      if (!r.error) return true;
      if (isRejection(r.error, r.status)) return false;
      throw new Error(r.error.message || '저장 실패');
    });
  }
  function delRows(table, rows, rd) {
    var c = sb();
    if (!rows.length) return Promise.resolve(true);
    if (table === 'family_routine_checks') {
      return run(c.from(table).delete().eq('check_date', rd).in('item_id', rows.map(function (r) { return r.item_id; })));
    }
    if (table === 'family_hidden') {
      var p = Promise.resolve(true);
      ['schedule', 'dday', 'ach'].forEach(function (kind) {
        var refs = rows.filter(function (r) { return r.kind === kind; }).map(function (r) { return r.ref; });
        if (refs.length) p = p.then(function (ok) {
          return run(c.from(table).delete().eq('kind', kind).in('ref', refs)).then(function (ok2) { return ok && ok2; });
        });
      });
      return p;
    }
    return run(c.from(table).delete().in('id', rows.map(function (r) { return r.id; })));
  }
  function syncTable(table, prev, next, rd) {
    var ups = [], dels = [];
    Object.keys(next).forEach(function (k) {
      if (!(k in prev)) ups.push(next[k]);
      else if (stable(prev[k]) !== stable(next[k])) {
        if (INSERT_ONLY[table]) dels.push(prev[k]);
        ups.push(next[k]);
      }
    });
    if (!NO_DELETE[table]) {
      Object.keys(prev).forEach(function (k) {
        if (k in next) return;
        /* 루틴 체크는 오늘 날짜 것만 지운다. 지난 날짜의 체크는 이력으로 남긴다 */
        if (table === 'family_routine_checks' && prev[k].check_date !== rd) return;
        dels.push(prev[k]);
      });
    }
    if (!ups.length && !dels.length) return Promise.resolve(true);
    return delRows(table, dels, rd).then(function (ok) {
      if (!ups.length) return ok;
      var q = INSERT_ONLY[table] ? sb().from(table).insert(ups) : sb().from(table).upsert(ups, { onConflict: CONFLICT[table] });
      return run(q).then(function (ok2) { return ok && ok2; });
    });
  }

  /* ---------- 올리기 / 받기 ---------- */
  function push(S) {
    if (!member) return Promise.resolve({ ok: false, msg: '로그인이 필요합니다' });
    var next = toRows(S), prev = snap || emptyMaps(), rejected = [];
    var rd = /^\d{4}-\d{2}-\d{2}$/.test(str(S && S.routineDate)) ? S.routineDate : today();
    var p = Promise.resolve();
    pushGen++; pushing++;
    TABLES.forEach(function (t) {
      p = p.then(function () { return syncTable(t, prev[t] || {}, next[t], rd); }).then(function (ok) {
        if (ok) { if (!snap) snap = emptyMaps(); snap[t] = next[t]; }
        else rejected.push(t);
      });
    });
    return p.then(function () { pushing--; saveSnap(); return { ok: true, rejected: rejected }; },
      function (err) { pushing--; saveSnap(); return { ok: false, msg: (err && err.message) || String(err) }; });
  }
  /* 서버 내용이 마지막으로 맞춘 것과 다르면 새 state 를, 같으면 null 을 돌려준다.
     받는 사이 올리기가 있었거나 accept() 가 false 면 결과를 버린다. 이때 snap 도 건드리지 않아야 한다.
     화면에 반영하지 않은 행이 snap 에만 들어가면, 다음 push 가 그 행을 '지운 것'으로 보고 서버에서 삭제한다. */
  function pull(base, force, accept) {
    if (!member) return Promise.resolve(null);
    var gen = pushGen;
    return loadDb().then(function (db) {
      if (pushing || gen !== pushGen || (accept && !accept())) return null;
      var S = fromDb(db, base), maps = toRows(S);
      if (!force && snap && stable(maps) === stable(snap)) return null;
      snap = maps; saveSnap();
      return S;
    });
  }

  /* ---------- 생성 데이터 (family_feed) ----------
     피클이 넣은 섹션을 { 섹션: 내용 } 으로 합친다. 원본 사진(media.*)은 커서 볼 때만 따로 받는다. */
  function feedRows(cols, media) {
    var q = sb().from('family_feed').select(cols);
    q = media ? q.like('section', 'media.%') : q.not('section', 'like', 'media.%');
    return q.order('section').then(function (r) {
      if (r.error) throw new Error('생성 데이터를 받지 못했습니다: ' + r.error.message);
      return r.data || [];
    });
  }
  function feedSig(rows) { return rows.map(function (r) { return r.section + '@' + r.updated_at; }).join('|'); }
  /* sig 를 주면 바뀐 것이 있을 때만 내용을 받고, 그대로면 null 을 돌려준다 */
  function feed(sig) {
    var first = sig === undefined ? Promise.resolve(true)
      : feedRows('section,updated_at').then(function (rows) { return feedSig(rows) !== sig; });
    return first.then(function (changed) {
      if (!changed) return null;
      return feedRows('section,payload,updated_at').then(function (rows) {
        var data = {}; rows.forEach(function (r) { data[r.section] = r.payload; });
        return { data: data, sig: feedSig(rows) };
      });
    });
  }
  function media() {
    return feedRows('section,payload', true).then(function (rows) {
      var m = {}; rows.forEach(function (r) { m[r.section.slice(6)] = r.payload; }); return m;
    });
  }

  /* ---------- 실시간 알림 ----------
     알림은 '무언가 바뀌었다'는 신호로만 쓰고, 내용은 pull 로 다시 받는다 (RLS·정렬·합치기를 한 곳에서 처리).
     서버가 테이블 구독을 확인해 준 뒤에만 live 로 본다. publication 에 테이블이 없으면 live 가 되지 않고
     화면은 기존 60초 주기 받기로 계속 동작한다. */
  function setLive(on, onLive) {
    if (live === on) return;
    live = on; showAccount();
    if (on) onLive();
  }
  function watch(onChange) {
    unwatch();
    if (!member) return;
    var ch = sb().channel('family-live');
    channel = ch;
    TABLES.forEach(function (t) {
      ch.on('postgres_changes', { event: '*', schema: 'public', table: t }, function () { if (channel === ch) onChange(); });
    });
    ch.on('system', {}, function (p) {
      if (channel !== ch || !p || p.extension !== 'postgres_changes') return;
      if (p.status !== 'ok') console.warn('실시간 구독 실패:', p.message);
      setLive(p.status === 'ok', onChange);   /* 끊겼다 다시 붙으면 그 사이 놓친 변경을 한 번 받는다 */
    });
    ch.subscribe(function (status) {
      if (channel === ch && status !== 'SUBSCRIBED') setLive(false);
    });
  }
  function unwatch() {
    var ch = channel;
    channel = null; setLive(false);
    if (ch) sb().removeChannel(ch);
  }

  /* ---------- 로그인 ---------- */
  function loginOverlay() {
    return new Promise(function (resolve) {
      var wrap = document.createElement('div');
      wrap.id = 'supaLogin';
      wrap.setAttribute('style', 'position:fixed;inset:0;z-index:99999;background:rgba(40,30,20,.55);display:flex;align-items:center;justify-content:center;padding:20px');
      wrap.innerHTML =
        '<form style="background:#fff;color:#222;border-radius:18px;padding:24px;width:100%;max-width:340px;box-shadow:0 12px 40px rgba(0,0,0,.25);font:inherit">' +
        '<div style="font-weight:700;font-size:18px;margin-bottom:6px">가족 계정 로그인</div>' +
        '<div style="font-size:13px;color:#666;margin-bottom:14px">이 기기에서 처음 한 번만 로그인하면 됩니다.</div>' +
        '<input name="email" type="email" autocomplete="username" placeholder="이메일" required style="width:100%;box-sizing:border-box;padding:12px;margin-bottom:8px;border:1px solid #ccc;border-radius:10px;font-size:16px">' +
        '<input name="password" type="password" autocomplete="current-password" placeholder="비밀번호" required style="width:100%;box-sizing:border-box;padding:12px;margin-bottom:8px;border:1px solid #ccc;border-radius:10px;font-size:16px">' +
        '<div data-err style="min-height:18px;font-size:13px;color:#c0392b;margin-bottom:8px"></div>' +
        '<button type="submit" style="width:100%;padding:12px;border:0;border-radius:10px;background:#D97757;color:#fff;font-size:16px;font-weight:700">로그인</button>' +
        '</form>';
      document.body.appendChild(wrap);
      var form = wrap.querySelector('form'), err = wrap.querySelector('[data-err]'), btn = wrap.querySelector('button');
      form.addEventListener('submit', function (e) {
        e.preventDefault();
        btn.disabled = true; err.textContent = '';
        sb().auth.signInWithPassword({ email: form.email.value.trim(), password: form.password.value }).then(function (r) {
          btn.disabled = false;
          if (r.error || !r.data || !r.data.session) { err.textContent = '이메일 또는 비밀번호가 맞지 않습니다'; return; }
          wrap.remove();
          resolve(r.data.session);
        }, function () { btn.disabled = false; err.textContent = '연결에 실패했습니다. 잠시 뒤 다시 시도해 주세요'; });
      });
      try { form.email.focus(); } catch (e) {}
    });
  }
  function ensureSession() {
    return sb().auth.getSession().then(function (r) {
      var s = r && r.data && r.data.session;
      return s || loginOverlay();
    });
  }
  function showAccount() {
    var el = document.getElementById('supaAcct');
    if (el) el.textContent = member ? ('로그인: ' + member.display_name + ' (' + member.member_key + ')' + (live ? ' · 실시간 연결됨' : '')) : '로그인되지 않음';
  }

  /* 화면을 열 때 한 번 부른다: 로그인 확인 -> 구성원 확인 -> (올리지 못한 변경 먼저 올림) -> 서버 상태 받기 */
  function open(base) {
    return ensureSession().then(function (session) {
      return sb().from('family_members').select('member_key,display_name,role').eq('user_id', session.user.id).maybeSingle();
    }).then(function (r) {
      if (r.error) throw new Error('구성원 확인 실패: ' + r.error.message);
      if (!r.data) {
        return sb().auth.signOut().then(function () { throw new Error('이 계정은 가족 구성원으로 등록되어 있지 않습니다'); });
      }
      member = r.data; showAccount();
      /* 지난번에 올리지 못한 이 기기의 변경이 있으면, 그때의 기준(snap)과 비교해 먼저 올린다 */
      var localAt = ls(K_AT) || '', syncedAt = ls(K_SYNC) || '', local = null, stored = null;
      try { local = JSON.parse(ls(K_STATE) || 'null'); } catch (e) {}
      try { stored = JSON.parse(ls(K_SNAP) || 'null'); } catch (e) {}
      if (local && stored && localAt && localAt !== syncedAt) {
        snap = stored;
        return push(local).then(function (res) {
          if (!res.ok) throw new Error('이 기기의 변경을 올리지 못했습니다: ' + res.msg);
          lsSet(K_SYNC, localAt);
        });
      }
    }).then(function () {
      return pull(base, true);
    }).then(function (S) {
      return { state: S, role: member.member_key };
    });
  }

  /* 다음에 다른 계정으로 로그인해도 이 계정의 내용이 섞이지 않게, 이 기기에 남은 사본도 지운다 */
  function signOut() {
    var done = function () {
      member = null; snap = null;
      [K_STATE, K_AT, K_SYNC, K_SNAP].forEach(function (k) { try { localStorage.removeItem(k); } catch (e) {} });
      try { location.reload(); } catch (e) {}
    };
    return sb().auth.signOut({ scope: 'local' }).then(done, done);
  }

  window.FamSupa = {
    ready: function () { return !!member; },
    member: function () { return member; },
    open: open, push: push, pull: pull, signOut: signOut, feed: feed, media: media,
    watch: watch, unwatch: unwatch, live: function () { return live; }
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', showAccount);
  else showAccount();
})();
