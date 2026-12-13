(() => {
  'use strict';

  const SUPABASE_URL = 'https://sugoevlddooivbgxxqfn.supabase.co';
  const SUPABASE_KEY = 'sb_publishable_xm3zggtnEySScvsiDqQolw_qzgOjcld';
  const META_PREFIX = 'ph1003:quiz-sync:v1:';
  const PENDING_RESET_PREFIX = 'ph1003:quiz-sync:pending-reset:v1:';
  const LAST_USER_KEY = 'ph1003:quiz-sync:last-user:v1';
  const CLIENT_SESSION_KEY = 'ph1003:quiz-sync:client-session:v1';
  const INTERACTION_WINDOW = 2500;
  const chapters = {
    chapter4: {
      key: 'ph1003:chapter4:review:122:v1',
      empty: () => ({ edition: 'gp1-4', answers: {} })
    },
    chapter5: {
      key: 'ph1003:chapter5:review:100:v1',
      empty: () => ({ edition: 'gp1-5', answers: {} })
    },
    chapter6: {
      key: 'ph1003:chapter6:review:200:v1',
      empty: () => ({ edition: 'gp1-6', answers: {} })
    },
    chapter7: {
      key: 'fieldnotes.ph1003.ch07.v2',
      empty: () => ({ last: 1, attempts: {} })
    },
    chapter8: {
      key: 'fieldnotes.ph1003.ch08.v1',
      empty: () => ({ last: 1, attempts: {} })
    }
  };

  let client;
  let user = null;
  let meta = {};
  let syncing = false;
  let lastUserInteractionAt = 0;
  let reconcileTimer = 0;
  let clientSessionId;
  const localSnapshots = {};
  const uploadTimers = {};
  const uploadChains = {};
  const pendingResets = new Set();

  function makeClientSessionId() {
    if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  }

  try {
    clientSessionId = sessionStorage.getItem(CLIENT_SESSION_KEY);
    if (!clientSessionId) {
      clientSessionId = makeClientSessionId();
      sessionStorage.setItem(CLIENT_SESSION_KEY, clientSessionId);
    }
  } catch {
    clientSessionId = makeClientSessionId();
  }

  for (const eventName of ['pointerdown', 'keydown', 'input', 'wheel', 'touchstart']) {
    document.addEventListener(eventName, () => {
      lastUserInteractionAt = Date.now();
    }, { capture: true, passive: true });
  }

  const panel = document.createElement('section');
  panel.className = 'quiz-sync';
  panel.innerHTML = `
    <button class="quiz-sync-toggle" type="button" aria-expanded="false">Đồng bộ</button>
    <div class="quiz-sync-panel" hidden>
      <h2>Đồng bộ tiến độ</h2>
      <p class="quiz-sync-status" role="status">Đang khởi tạo kết nối...</p>
      <form class="quiz-sync-form">
        <label>Email<input name="email" type="email" autocomplete="email" required></label>
        <label>Mật khẩu<input name="password" type="password" autocomplete="current-password" minlength="6" required></label>
        <div class="quiz-sync-actions">
          <button type="submit" data-action="login">Đăng nhập</button>
          <button type="button" data-action="signup">Tạo tài khoản</button>
        </div>
      </form>
      <div class="quiz-sync-account" hidden>
        <p class="quiz-sync-email"></p>
        <button type="button" data-action="logout">Đăng xuất</button>
      </div>
      <p class="quiz-sync-note">Dùng cùng tài khoản trên máy tính và iPad. Tiến độ cũ trên thiết bị này sẽ được giữ và đồng bộ sau khi đăng nhập.</p>
    </div>`;
  document.body.appendChild(panel);

  const style = document.createElement('style');
  style.textContent = `
    .quiz-sync{position:fixed;right:16px;bottom:16px;z-index:10000;font:14px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif;color:#17212b}
    .quiz-sync-toggle,.quiz-sync button{border:0;border-radius:8px;padding:10px 14px;background:#245b79;color:#fff;font:inherit;font-weight:600;cursor:pointer}
    .quiz-sync-toggle{box-shadow:0 3px 14px #0003}
    .quiz-sync-panel{position:absolute;right:0;bottom:52px;width:min(340px,calc(100vw - 32px));padding:16px;border:1px solid #d5dce2;border-radius:12px;background:#fff;box-shadow:0 8px 32px #0003}
    .quiz-sync-panel h2{margin:0 0 8px;font-size:18px}
    .quiz-sync-panel p{margin:8px 0}
    .quiz-sync-status{min-height:1.5em;color:#3b5364}
    .quiz-sync-status[data-error="true"]{color:#a32222}
    .quiz-sync-form label{display:block;margin:10px 0;font-weight:600}
    .quiz-sync-form input{display:block;width:100%;margin-top:4px;padding:9px;border:1px solid #aeb9c2;border-radius:6px;font:inherit}
    .quiz-sync-actions{display:flex;gap:8px;flex-wrap:wrap}
    .quiz-sync-actions button[data-action="signup"]{background:#52636e}
    .quiz-sync-account button{background:#52636e}
    .quiz-sync-note{font-size:12px;color:#52636e}
    @media(prefers-color-scheme:dark){.quiz-sync{color:#e8edf0}.quiz-sync-panel{background:#20272c;border-color:#48535b}.quiz-sync-status{color:#b8d2e3}.quiz-sync-status[data-error="true"]{color:#ffaaaa}.quiz-sync-form input{background:#151a1e;color:#f4f6f7;border-color:#62717b}.quiz-sync-note{color:#b5c0c6}}
  `;
  document.head.appendChild(style);

  const toggleButton = panel.querySelector('.quiz-sync-toggle');
  const form = panel.querySelector('.quiz-sync-form');
  const status = panel.querySelector('.quiz-sync-status');
  const accountBox = panel.querySelector('.quiz-sync-account');
  const emailLabel = panel.querySelector('.quiz-sync-email');

  function setStatus(message, isError = false) {
    status.textContent = message;
    status.dataset.error = String(isError);
  }

  function metadataKey() {
    return META_PREFIX + (user?.id || 'anonymous');
  }

  function loadMeta() {
    try {
      meta = JSON.parse(localStorage.getItem(metadataKey()) || '{}');
    } catch (error) {
      meta = {};
      setStatus(`Không đọc được thông tin đồng bộ trên thiết bị: ${error.message}`, true);
    }
  }

  function saveMeta() {
    try {
      localStorage.setItem(metadataKey(), JSON.stringify(meta));
    } catch (error) {
      setStatus(`Không lưu được trạng thái đồng bộ trên thiết bị: ${error.message}`, true);
    }
  }

  function loadPendingResets(userId) {
    pendingResets.clear();
    try {
      const saved = JSON.parse(localStorage.getItem(PENDING_RESET_PREFIX + userId) || '[]');
      if (Array.isArray(saved)) {
        for (const chapter of saved) {
          if (Object.prototype.hasOwnProperty.call(chapters, chapter)) pendingResets.add(chapter);
        }
      }
    } catch (error) {
      setStatus(`Không đọc được yêu cầu đặt lại đang chờ: ${error.message}`, true);
    }
  }

  function savePendingResets() {
    try {
      const lastUser = user?.id || localStorage.getItem(LAST_USER_KEY) || 'anonymous';
      localStorage.setItem(PENDING_RESET_PREFIX + lastUser, JSON.stringify([...pendingResets]));
    } catch (error) {
      setStatus(`Không lưu được yêu cầu đặt lại đang chờ: ${error.message}`, true);
    }
  }

  function parseData(chapter, value) {
    const empty = chapters[chapter].empty();
    if (!value) return empty;
    try {
      const parsed = typeof value === 'string' ? JSON.parse(value) : value;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return empty;
      return parsed;
    } catch {
      return empty;
    }
  }

  function hasProgress(chapter, data) {
    const items = chapter === 'chapter4' || chapter === 'chapter5' || chapter === 'chapter6' ? data.answers : data.attempts;
    return !!items && typeof items === 'object' && Object.keys(items).length > 0;
  }

  function recordTime(record) {
    const time = Date.parse(record?._sync?.updatedAt || '');
    return Number.isFinite(time) ? time : 0;
  }

  function mergeQuestionRecords(left, right) {
    const merged = {};
    for (const id of new Set([...Object.keys(left || {}), ...Object.keys(right || {})])) {
      const a = left?.[id];
      const b = right?.[id];
      if (b?._sync?.clientSessionId === clientSessionId) {
        if (a) merged[id] = a;
        continue;
      }
      if (!a) {
        if (b) merged[id] = b;
        continue;
      }
      if (!b) {
        merged[id] = a;
        continue;
      }
      const aTime = recordTime(a);
      const bTime = recordTime(b);
      const useRemote = bTime > aTime ||
        (bTime === aTime && String(b._sync?.clientSessionId || '') > String(a._sync?.clientSessionId || ''));
      merged[id] = useRemote ? b : a;
    }
    return merged;
  }

  function recordsAfterReset(records, resetAt) {
    if (!resetAt) return records || {};
    return Object.fromEntries(
      Object.entries(records || {}).filter(([, record]) => recordTime(record) > resetAt)
    );
  }

  function mergeData(chapter, local, remote) {
    const merged = chapters[chapter].empty();
    const resetAt = Math.max(Date.parse(local._resetAt || '') || 0, Date.parse(remote._resetAt || '') || 0);
    if (resetAt) {
      merged._reset = true;
      merged._resetAt = new Date(resetAt).toISOString();
    }
    if (chapter === 'chapter4' || chapter === 'chapter5' || chapter === 'chapter6') {
      merged.answers = mergeQuestionRecords(
        recordsAfterReset(local.answers, resetAt),
        recordsAfterReset(remote.answers, resetAt)
      );
      return merged;
    }
    merged.last = Number.isInteger(local.last) ? local.last : 1;
    merged.attempts = mergeQuestionRecords(
      recordsAfterReset(local.attempts, resetAt),
      recordsAfterReset(remote.attempts, resetAt)
    );
    return merged;
  }

  function addRecordVersions(chapter, data, previous, fallbackTime = Date.now()) {
    const field = chapter === 'chapter4' || chapter === 'chapter5' || chapter === 'chapter6' ? 'answers' : 'attempts';
    const records = data[field] && typeof data[field] === 'object' && !Array.isArray(data[field])
      ? data[field]
      : {};
    const oldRecords = previous?.[field] || {};
    for (const [id, record] of Object.entries(records)) {
      if (!record || typeof record !== 'object' || Array.isArray(record)) {
        delete records[id];
        continue;
      }
      const previousRecord = oldRecords[id];
      const currentValue = { ...record };
      delete currentValue._sync;
      const previousValue = previousRecord ? { ...previousRecord } : null;
      if (previousValue) delete previousValue._sync;
      const unchanged = previousRecord && stable(currentValue) === stable(previousValue);
      const existingVersion = record?._sync;
      const previousTime = recordTime(previousRecord);
      const preserveVersion = existingVersion?.updatedAt && (!previousRecord || unchanged);
      let timestamp;
      let sessionId;
      if (preserveVersion) {
        timestamp = existingVersion.updatedAt;
        sessionId = existingVersion.clientSessionId;
      } else if (unchanged && previousTime) {
        timestamp = previousRecord._sync.updatedAt;
        sessionId = previousRecord._sync.clientSessionId;
      } else {
        timestamp = new Date(previousRecord
          ? Math.max(Date.now(), previousTime + 1, fallbackTime)
          : fallbackTime).toISOString();
        sessionId = clientSessionId;
      }
      records[id] = {
        ...currentValue,
        _sync: {
          updatedAt: timestamp,
          clientSessionId: sessionId
        }
      };
    }
    data[field] = records;
    return data;
  }

  function cloudData(chapter, data) {
    const result = { ...data, clientSessionId, updatedAt: new Date().toISOString() };
    if (chapter === 'chapter7' || chapter === 'chapter8') delete result.last;
    return result;
  }

  function stable(value) {
    if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
    if (value && typeof value === 'object') {
      return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`;
    }
    return JSON.stringify(value);
  }

  function sameData(left, right) {
    return stable(left) === stable(right);
  }

  function readLocal(chapter) {
    try {
      return localStorage.getItem(chapters[chapter].key);
    } catch (error) {
      setStatus(`Không đọc được tiến độ cục bộ: ${error.message}`, true);
      return null;
    }
  }

  function writeLocal(chapter, data) {
    const raw = JSON.stringify(data);
    try {
      localStorage.setItem(chapters[chapter].key, raw);
      localSnapshots[chapter] = raw;
      window.dispatchEvent(new CustomEvent('quiz-progress-sync', { detail: { chapter } }));
      return true;
    } catch (error) {
      setStatus(`Không cập nhật được tiến độ trên thiết bị: ${error.message}`, true);
      return false;
    }
  }

  async function getChapterRow(chapter) {
    const { data, error } = await client
      .from('quiz_progress')
      .select('chapter, data, updated_at')
      .eq('user_id', user.id)
      .eq('chapter', chapter)
      .maybeSingle();
    if (error) throw error;
    return data;
  }

  async function putChapterRow(chapter, data) {
    const { data: row, error } = await client
      .from('quiz_progress')
      .upsert({
        user_id: user.id,
        chapter,
        data: cloudData(chapter, data),
        updated_at: new Date().toISOString()
      }, { onConflict: 'user_id,chapter' })
      .select('updated_at')
      .single();
    if (error) throw error;
    meta[chapter] = { ...(meta[chapter] || {}), syncedAt: row.updated_at };
    saveMeta();
  }

  async function reconcile() {
    if (!user || syncing) return;
    const quietFor = Date.now() - lastUserInteractionAt;
    if (quietFor < INTERACTION_WINDOW) {
      clearTimeout(reconcileTimer);
      reconcileTimer = window.setTimeout(reconcile, INTERACTION_WINDOW - quietFor);
      return;
    }
    syncing = true;
    setStatus('Đang đồng bộ tiến độ...');
    try {
      loadMeta();
      for (const chapter of Object.keys(chapters)) {
        const localRaw = readLocal(chapter);
        const local = parseData(chapter, localRaw);
        if (pendingResets.has(chapter)) {
          if (uploadTimers[chapter]) {
            clearTimeout(uploadTimers[chapter]);
            delete uploadTimers[chapter];
          }
          const resetData = {
            ...(hasProgress(chapter, local) ? local : chapters[chapter].empty()),
            _reset: true,
            _resetAt: local._resetAt || new Date().toISOString()
          };
          if (!sameData(local, resetData)) writeLocal(chapter, resetData);
          await putChapterRow(chapter, resetData);
          pendingResets.delete(chapter);
          savePendingResets();
          continue;
        }
        const row = await getChapterRow(chapter);
        const quietFor = Date.now() - lastUserInteractionAt;
        if (quietFor < INTERACTION_WINDOW) {
          clearTimeout(reconcileTimer);
          reconcileTimer = window.setTimeout(reconcile, INTERACTION_WINDOW - quietFor);
          continue;
        }
        if (!row) {
          addRecordVersions(chapter, local, null, Number(meta[chapter]?.changedAt || Date.now()));
          if (!sameData(parseData(chapter, localRaw), local)) writeLocal(chapter, local);
          if (hasProgress(chapter, local)) await putChapterRow(chapter, local);
          continue;
        }

        const remote = parseData(chapter, row.data);
        if (remote._reset && !remote._resetAt) remote._resetAt = row.updated_at;
        const hasResetAt = Math.max(Date.parse(local._resetAt || '') || 0, Date.parse(remote._resetAt || '') || 0);
        const remoteFallback = hasResetAt ? 0 : Date.parse(row.updated_at) || 0;
        addRecordVersions(chapter, remote, null, remoteFallback);
        const localFallback = hasResetAt
          ? 0
          : Number(meta[chapter]?.changedAt || Date.now());
        addRecordVersions(chapter, local, null, localFallback);
        if (!sameData(parseData(chapter, localRaw), local)) writeLocal(chapter, local);
        const merged = mergeData(chapter, local, remote);

        if (!sameData(local, merged)) writeLocal(chapter, merged);

        if (!sameData(remote, merged)) await putChapterRow(chapter, merged);
        meta[chapter] = { ...(meta[chapter] || {}), syncedAt: row.updated_at };
        saveMeta();
      }
      setStatus('Đã đồng bộ. Dùng cùng tài khoản trên các thiết bị.');
    } catch (error) {
      setStatus(`Đồng bộ thất bại: ${error.message}`, true);
    } finally {
      syncing = false;
    }
  }

  async function uploadChapter(chapter, raw, reset) {
    if (!user || !client) return;
    if (syncing) {
      window.setTimeout(() => uploadChapter(chapter, readLocal(chapter), reset), 500);
      return;
    }
    syncing = true;
    try {
      const local = parseData(chapter, raw);
      const row = await getChapterRow(chapter);
      const remote = row ? parseData(chapter, row.data) : chapters[chapter].empty();
      if (remote._reset && !remote._resetAt && row) remote._resetAt = row.updated_at;
      const resetAt = Math.max(Date.parse(local._resetAt || '') || 0, Date.parse(remote._resetAt || '') || 0);
      if (row) addRecordVersions(chapter, remote, null, resetAt ? 0 : Date.parse(row.updated_at) || 0);
      const localFallback = resetAt
        ? 0
        : Number(meta[chapter]?.changedAt || Date.now());
      addRecordVersions(chapter, local, null, localFallback);

      const data = mergeData(chapter, local, remote);
      if (reset) {
        data._reset = true;
        data._resetAt = local._resetAt || new Date().toISOString();
      }
      await putChapterRow(chapter, data);
      if (reset) {
        pendingResets.delete(chapter);
        savePendingResets();
      }
      setStatus('Đã lưu tiến độ lên tài khoản.');
    } catch (error) {
      setStatus(`Không lưu được lên đám mây: ${error.message}`, true);
    } finally {
      syncing = false;
    }
  }

  function queueUpload(chapter, raw, reset = false) {
    const previous = parseData(chapter, localSnapshots[chapter]);
    const current = parseData(chapter, raw);
    const clearedProgress = !hasProgress(chapter, current) && hasProgress(chapter, previous);
    if (reset || clearedProgress) {
      pendingResets.add(chapter);
      current._reset = true;
      current._resetAt = reset
        ? new Date().toISOString()
        : current._resetAt || new Date().toISOString();
      savePendingResets();
    } else if (previous._resetAt && !current._resetAt) {
      current._resetAt = previous._resetAt;
      current._reset = true;
    }
    const resetAt = Date.parse(current._resetAt || '') || 0;
    addRecordVersions(chapter, current, previous, Math.max(Date.now(), resetAt + 1));
    const versionedRaw = JSON.stringify(current);
    try {
      localStorage.setItem(chapters[chapter].key, versionedRaw);
    } catch (error) {
      setStatus(`Không lưu được phiên bản tiến độ trên thiết bị: ${error.message}`, true);
    }
    localSnapshots[chapter] = versionedRaw;
    if (uploadTimers[chapter]) clearTimeout(uploadTimers[chapter]);
    uploadTimers[chapter] = setTimeout(async () => {
      delete uploadTimers[chapter];
      const reset = pendingResets.has(chapter);
      if (!user) {
        setStatus('Tiến độ đang lưu trên thiết bị. Đăng nhập để đồng bộ.');
        return;
      }
      meta[chapter] = { ...(meta[chapter] || {}), changedAt: Date.now() };
      saveMeta();
      const task = () => uploadChapter(chapter, versionedRaw, reset);
      uploadChains[chapter] = (uploadChains[chapter] || Promise.resolve())
        .then(task)
        .catch(error => setStatus(`Không lưu được lên đám mây: ${error.message}`, true));
    }, 350);
  }

  function showSignedIn(session) {
    const nextUser = session?.user || null;
    if (nextUser?.id !== user?.id) {
      user = nextUser;
      if (user) {
        try {
          localStorage.setItem(LAST_USER_KEY, user.id);
        } catch (error) {
          setStatus(`Không lưu được tài khoản đồng bộ trên thiết bị: ${error.message}`, true);
        }
        loadPendingResets(user.id);
      }
    } else {
      user = nextUser;
    }
    form.hidden = !!user;
    accountBox.hidden = !user;
    if (user) {
      emailLabel.textContent = user.email || 'Đã đăng nhập';
      loadMeta();
    }
  }

  async function initializeAuth() {
    if (!window.supabase?.createClient) {
      setStatus('Không tải được thư viện Supabase. Kiểm tra kết nối mạng rồi tải lại trang.', true);
      return;
    }
    client = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY);
    client.auth.onAuthStateChange((_event, session) => {
      window.setTimeout(async () => {
        showSignedIn(session);
        if (session?.user) await reconcile();
        else setStatus('Tiến độ đang lưu trên thiết bị. Đăng nhập để đồng bộ.');
      }, 0);
    });
    const { data, error } = await client.auth.getSession();
    if (error) throw error;
    showSignedIn(data.session);
    if (data.session?.user) await reconcile();
    else setStatus('Đăng nhập để đồng bộ tiến độ giữa các thiết bị.');
  }

  async function submitAuth(action) {
    if (!form.reportValidity()) return;
    const email = form.elements.email.value.trim();
    const password = form.elements.password.value;
    setStatus(action === 'signup' ? 'Đang tạo tài khoản...' : 'Đang đăng nhập...');
    const result = action === 'signup'
      ? await client.auth.signUp({
        email,
        password,
        options: { emailRedirectTo: window.location.href.split('#')[0] }
      })
      : await client.auth.signInWithPassword({ email, password });
    if (result.error) throw result.error;
    if (action === 'signup' && !result.data.session) {
      setStatus('Đã tạo tài khoản. Hãy xác nhận email, rồi quay lại đây để đăng nhập.');
      return;
    }
    if (result.data.session) {
      showSignedIn(result.data.session);
      await reconcile();
    }
  }

  toggleButton.addEventListener('click', () => {
    const content = panel.querySelector('.quiz-sync-panel');
    const opening = content.hidden;
    content.hidden = !opening;
    toggleButton.setAttribute('aria-expanded', String(opening));
  });

  form.addEventListener('submit', async event => {
    event.preventDefault();
    try {
      await submitAuth('login');
    } catch (error) {
      setStatus(error.message || 'Đăng nhập thất bại.', true);
    }
  });

  panel.querySelector('[data-action="signup"]').addEventListener('click', async () => {
    try {
      await submitAuth('signup');
    } catch (error) {
      setStatus(error.message || 'Không thể tạo tài khoản.', true);
    }
  });

  panel.querySelector('[data-action="logout"]').addEventListener('click', async () => {
    try {
      const { error } = await client.auth.signOut();
      if (error) throw error;
      showSignedIn(null);
      setStatus('Đã đăng xuất. Tiến độ trên thiết bị vẫn được giữ.');
    } catch (error) {
      setStatus(error.message || 'Đăng xuất thất bại.', true);
    }
  });

  for (const chapter of Object.keys(chapters)) {
    localSnapshots[chapter] = readLocal(chapter);
  }

  window.quizProgressSync = { save: queueUpload };
  window.addEventListener('focus', () => {
    if (user) reconcile();
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && user) reconcile();
  });
  window.addEventListener('online', () => {
    if (user) reconcile();
  });
  window.setInterval(() => {
    if (user && !document.hidden) reconcile();
  }, 45000);

  const library = document.createElement('script');
  library.src = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2';
  library.async = true;
  library.onload = () => initializeAuth().catch(error => {
    setStatus(`Không khởi tạo được Supabase: ${error.message}`, true);
  });
  library.onerror = () => {
    setStatus('Không tải được thư viện Supabase. Kiểm tra kết nối mạng rồi tải lại trang.', true);
  };
  document.head.appendChild(library);
})();
