(() => {
  const { CATEGORIES, CARDS, SCENARIOS, PLAN_MONTHS, DAILY_LESSONS, CARD_PROMPTS, VOWELS, CONSONANTS, AUDIO_MAP } = window.CAMINO_DATA;

  // ---------- Persistent Local State (Preserved across all updates) ----------
  const STORAGE_KEY = 'camino_spanish_webapp_v1';
  const BACKUP_STORAGE_KEY = 'camino_spanish_webapp_backup_v1';
  const COMMON_TIMEZONES = [
    'Asia/Hong_Kong',
    'Europe/Madrid',
    'Europe/Paris',
    'Europe/London',
    'Asia/Singapore',
    'Asia/Taipei',
    'Asia/Tokyo',
    'Australia/Sydney',
    'America/New_York',
    'America/Chicago',
    'America/Los_Angeles',
    'UTC'
  ];

  function detectTimeZone() {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Hong_Kong';
    } catch {
      return 'Asia/Hong_Kong';
    }
  }

  function makeClientId() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'camino-' + Math.random().toString(36).slice(2) + Date.now().toString(36);
  }

  function normalizeState(p, fallback) {
    return {
      clientId: (p && p.clientId) || fallback.clientId,
      ratings: (p && p.ratings && typeof p.ratings === 'object') ? p.ratings : {},
      completedWeeks: (p && p.completedWeeks && typeof p.completedWeeks === 'object') ? p.completedWeeks : {},
      sessions: (p && Array.isArray(p.sessions)) ? p.sessions : [],
      rpHelp: (p && typeof p.rpHelp === 'boolean') ? p.rpHelp : true,
      reminderTime: (p && p.reminderTime) || '18:00',
      reminderEndDate: (p && p.reminderEndDate) || '2027-07-01',
      reminderTz: (p && p.reminderTz) || fallback.reminderTz,
      lastLocalNotifiedDate: (p && p.lastLocalNotifiedDate) || null
    };
  }

  function loadState() {
    const fallback = {
      clientId: makeClientId(),
      ratings: {},
      completedWeeks: {},
      sessions: [],
      rpHelp: true,
      reminderTime: '18:00',
      reminderEndDate: '2027-07-01',
      reminderTz: detectTimeZone(),
      lastLocalNotifiedDate: null
    };
    for (const key of [STORAGE_KEY, BACKUP_STORAGE_KEY]) {
      try {
        const raw = localStorage.getItem(key);
        if (!raw) continue;
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          return normalizeState(parsed, fallback);
        }
      } catch {}
    }
    return fallback;
  }

  let state = loadState();
  function saveState() {
    try {
      const serialized = JSON.stringify(state);
      localStorage.setItem(STORAGE_KEY, serialized);
      localStorage.setItem(BACKUP_STORAGE_KEY, serialized);
    } catch {}
  }

  let activeTab = 'today';
  let activeCat = 'today-new';
  let lastTodayNewDay = null;
  let listView = false;
  let searchQuery = '';
  let filteredDeck = [];
  let cardIndex = 0;
  let isFlipped = false;

  let activeScenarioIdx = 0;
  let scStep = 0;

  // Timer (15:00 = 900s)
  const TIMER_TOTAL = 900;
  let timerLeft = TIMER_TOTAL;
  let timerInterval = null;

  // Push state
  let serverConfig = null;
  let swRegistration = null;
  let pushSubscribed = false;
  let nudgeDismissedToday = false;

  function escapeHtml(str) {
    return String(str).replace(/[&<>"']/g, s => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[s]));
  }

  function getLocalParts(date = new Date(), tz = state.reminderTz) {
    try {
      const fmt = new Intl.DateTimeFormat('en-CA', {
        timeZone: tz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23'
      });
      const parts = {};
      for (const p of fmt.formatToParts(date)) {
        if (p.type !== 'literal') parts[p.type] = p.value;
      }
      const hh = parts.hour === '24' ? '00' : parts.hour;
      return { localDate: `${parts.year}-${parts.month}-${parts.day}`, localTime: `${hh}:${parts.minute}` };
    } catch {
      const d = new Date();
      return {
        localDate: d.toISOString().slice(0, 10),
        localTime: `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
      };
    }
  }

  function todayISO() {
    return getLocalParts().localDate;
  }

  // ---------- Native MP3 Audio Engine (with Web Audio API fallback) ----------
  let audioElement = null;
  let currentAudio = null;
  let currentSource = null;
  let audioCtx = null;
  const decodedCache = {};

  function getAudioElement() {
    if (!audioElement) {
      audioElement = document.createElement('audio');
      audioElement.id = 'trainer-audio';
      audioElement.preload = 'auto';
      audioElement.setAttribute('playsinline', '');
      audioElement.setAttribute('webkit-playsinline', '');
      audioElement.style.display = 'none';
      document.body.appendChild(audioElement);
    }
    return audioElement;
  }

  function getAudioContext() {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return null;
    if (!audioCtx) audioCtx = new Ctx();
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    return audioCtx;
  }

  function stopAudio() {
    if (currentSource) {
      try { currentSource.stop(); currentSource.disconnect(); } catch {}
      currentSource = null;
    }
    if (audioElement) {
      try { audioElement.pause(); } catch {}
    }
    currentAudio = null;
    if ('speechSynthesis' in window) {
      try { window.speechSynthesis.cancel(); } catch {}
    }
  }

  function showAudioNotice(msg) {
    const el = document.getElementById('audio-notice');
    el.textContent = msg;
    el.classList.remove('hidden');
  }

  function hideAudioNotice() {
    document.getElementById('audio-notice').classList.add('hidden');
  }

  async function playViaWebAudio(url, rate) {
    const ctx = getAudioContext();
    if (!ctx) throw new Error('Web Audio unavailable');
    let buf = decodedCache[url];
    if (!buf) {
      const resp = await fetch(url);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const arr = await resp.arrayBuffer();
      buf = await new Promise((resolve, reject) => {
        ctx.decodeAudioData(arr, resolve, (e) => reject(e || new Error('decode failed')));
      });
      decodedCache[url] = buf;
    }
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = rate;
    src.connect(ctx.destination);
    src.onended = () => { if (currentSource === src) currentSource = null; };
    currentSource = src;
    src.start(0);
  }

  function speakFallbackTTS(text, lang, rate) {
    if ('speechSynthesis' in window && typeof SpeechSynthesisUtterance !== 'undefined') {
      const voices = window.speechSynthesis.getVoices();
      const match = voices.find(v => v.lang === lang) || voices.find(v => v.lang.toLowerCase().startsWith(lang.slice(0, 2).toLowerCase()));
      if (match) {
        const u = new SpeechSynthesisUtterance(text);
        u.voice = match;
        u.lang = match.lang;
        u.rate = rate;
        window.speechSynthesis.speak(u);
        return true;
      }
    }
    return false;
  }

  function speak(text, lang = 'es-ES', rate = 0.98) {
    const clean = String(text || '').trim();
    const key = `${lang}::${clean}`;
    const mp3Url = AUDIO_MAP[key];
    const safeRate = Math.min(1.5, Math.max(0.5, rate));
    stopAudio();
    hideAudioNotice();
    try { getAudioContext(); } catch {}

    if (mp3Url) {
      const el = getAudioElement();
      const applyRate = () => {
        try {
          el.preservesPitch = true;
          el.mozPreservesPitch = true;
          el.webkitPreservesPitch = true;
          el.playbackRate = safeRate;
        } catch {}
      };
      const fallback = () => {
        if (currentAudio !== el) return;
        playViaWebAudio(mp3Url, safeRate).catch(() => {
          if (!speakFallbackTTS(clean, lang, safeRate)) {
            showAudioNotice('Audio playback was blocked. Tap again or unmute your device.');
          }
        });
      };

      const same = el.dataset.audioKey === key;
      el.onloadedmetadata = applyRate;
      el.onplaying = applyRate;
      el.onerror = fallback;
      if (!same) {
        el.src = mp3Url;
        el.dataset.audioKey = key;
      } else if (el.readyState > 0) {
        try { el.currentTime = 0; } catch {}
      }
      applyRate();
      currentAudio = el;
      const p = el.play();
      if (p && typeof p.then === 'function') {
        p.then(() => { applyRate(); hideAudioNotice(); }).catch((err) => {
          if (err && err.name === 'AbortError') return;
          fallback();
        });
      }
      return;
    }

    if (!speakFallbackTTS(clean, lang, safeRate)) {
      showAudioNotice(`No audio clip found for "${clean}".`);
    }
  }

  document.addEventListener('pointerdown', () => {
    try { getAudioContext(); } catch {}
  }, { once: true, passive: true });

  // ---------- Daily 18:00 Reminders (Web Push + Local Watcher + .ics) ----------
  function urlBase64ToUint8Array(base64String) {
    const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
    const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
    const raw = atob(base64);
    const output = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) output[i] = raw.charCodeAt(i);
    return output;
  }

  function populateTimeZones() {
    const sel = document.getElementById('rem-tz');
    const list = [...COMMON_TIMEZONES];
    if (state.reminderTz && !list.includes(state.reminderTz)) list.unshift(state.reminderTz);
    sel.innerHTML = list.map(tz => `<option value="${escapeHtml(tz)}">${escapeHtml(tz)}</option>`).join('');
    sel.value = state.reminderTz;
    document.getElementById('rem-time').value = state.reminderTime;
    document.getElementById('rem-end-date').value = state.reminderEndDate;
    updateIcsLinks();
  }

  let icsBlobUrl = null;

  function buildClientIcsContent() {
    const reminderTime = state.reminderTime || '18:00';
    const tz = state.reminderTz || detectTimeZone();
    const endDate = state.reminderEndDate || '2027-07-01';
    const appUrl = window.location.href.split('#')[0];

    const [hh, mm] = reminderTime.split(':').map(Number);
    const endTotal = hh * 60 + mm + 15;
    const endHH = String(Math.floor(endTotal / 60) % 24).padStart(2, '0');
    const endMM = String(endTotal % 60).padStart(2, '0');

    const now = new Date();
    const { localDate } = getLocalParts(now, tz);
    const startCompact = localDate.replace(/-/g, '');
    const dtStart = `${startCompact}T${String(hh).padStart(2, '0')}${String(mm).padStart(2, '0')}00`;
    const dtEnd = `${startCompact}T${endHH}${endMM}00`;
    const untilUtc = `${endDate.replace(/-/g, '')}T235959Z`;
    const stampUtc = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');

    return [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Camino Frances Spanish Trainer//Daily 1800 Reminder//EN',
      'CALSCALE:GREGORIAN',
      'METHOD:PUBLISH',
      'X-WR-CALNAME:Camino Spanish 15-Min Daily',
      `X-WR-TIMEZONE:${tz}`,
      'BEGIN:VEVENT',
      `UID:camino-spanish-daily-${reminderTime.replace(':', '')}-${endDate}@camino-trainer`,
      `DTSTAMP:${stampUtc}`,
      `DTSTART;TZID=${tz}:${dtStart}`,
      `DTEND;TZID=${tz}:${dtEnd}`,
      `RRULE:FREQ=DAILY;UNTIL=${untilUtc}`,
      'SUMMARY:¡Buen Camino! 15-min Spanish Practice',
      `DESCRIPTION:Finish today's 15-minute Camino Francés Spanish session (5m review + 5m new phrases + 5m guided role-play). Target: July 1, 2027.\\nOpen trainer: ${appUrl}`,
      `URL:${appUrl}`,
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      'DESCRIPTION:¡Buen Camino! Time for your 15-minute Spanish session.',
      'TRIGGER:PT0M',
      'END:VALARM',
      'END:VEVENT',
      'END:VCALENDAR'
    ].join('\r\n') + '\r\n';
  }

  function updateIcsLinks() {
    const btnMain = document.getElementById('btn-download-ics');
    const btnToday = document.getElementById('today-ics-link');
    const fname = `camino-spanish-${(state.reminderTime || '18:00').replace(':', '')}-daily-until-${state.reminderEndDate || '2027-07-01'}.ics`;

    let href;
    if (serverConfig) {
      const qs = new URLSearchParams({
        time: state.reminderTime,
        tz: state.reminderTz,
        end: state.reminderEndDate,
        url: window.location.href.split('#')[0]
      }).toString();
      href = `/api/reminder.ics?${qs}`;
    } else {
      if (icsBlobUrl) {
        try { URL.revokeObjectURL(icsBlobUrl); } catch {}
      }
      const blob = new Blob([buildClientIcsContent()], { type: 'text/calendar;charset=utf-8' });
      icsBlobUrl = URL.createObjectURL(blob);
      href = icsBlobUrl;
    }

    btnMain.href = href;
    btnMain.setAttribute('download', fname);
    btnToday.href = href;
    btnToday.setAttribute('download', fname);
    document.getElementById('ics-preview-time').textContent = state.reminderTime;
    document.getElementById('ics-preview-end').textContent = state.reminderEndDate;
    document.getElementById('ics-preview-tz').textContent = state.reminderTz;
  }

  function showPushFeedback(msg, type = 'ok') {
    const el = document.getElementById('push-feedback');
    el.textContent = msg;
    el.className = `feedback-box ${type === 'ok' ? 'ok' : 'warn'}`;
    el.classList.remove('hidden');
  }

  function updateReminderUI() {
    const badge = document.getElementById('push-status-badge');
    const txt = document.getElementById('push-status-text');
    const enableBtn = document.getElementById('btn-enable-push');
    const testBtn = document.getElementById('btn-test-push');
    const disableBtn = document.getElementById('btn-disable-push');
    const navDot = document.getElementById('nav-reminder-dot');
    const statRem = document.getElementById('stat-reminder');
    const todaySum = document.getElementById('today-reminder-summary');

    if (pushSubscribed) {
      badge.textContent = 'Push Active';
      badge.className = 'badge badge-success';
      txt.textContent = `Daily at ${state.reminderTime} (${state.reminderTz}) until ${state.reminderEndDate}`;
      enableBtn.textContent = `Save ${state.reminderTime} Schedule`;
      testBtn.disabled = false;
      disableBtn.classList.remove('hidden');
      navDot.classList.remove('hidden');
      statRem.textContent = `${state.reminderTime} daily ✓`;
      todaySum.textContent = `Web Push active: daily at ${state.reminderTime} (${state.reminderTz}) until ${state.reminderEndDate}. Skips automatically once today is marked complete.`;
    } else if (!serverConfig) {
      badge.textContent = 'Calendar Alarm Ready';
      badge.className = 'badge badge-success';
      txt.textContent = `Static HTTPS mode — tap "Download 18:00 Daily .ics" for native iPhone/Android alarms through ${state.reminderEndDate}.`;
      enableBtn.textContent = `Enable In-Browser ${state.reminderTime} Alert`;
      testBtn.disabled = false;
      testBtn.textContent = 'Test Browser Alert';
      disableBtn.classList.add('hidden');
      navDot.classList.remove('hidden');
      statRem.textContent = `${state.reminderTime} (.ics ready)`;
      todaySum.textContent = `Tap "Add to Calendar (.ics)" to add a guaranteed daily ${state.reminderTime} alarm to your iPhone/Calendar through ${state.reminderEndDate}.`;
    } else {
      const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
      badge.textContent = supported ? 'Not Enabled' : 'Calendar Mode';
      badge.className = 'badge badge-warning';
      txt.textContent = supported
        ? `Ready to activate daily ${state.reminderTime} push through ${state.reminderEndDate}`
        : 'Browser does not support Web Push — use the 1-tap .ics Calendar Alarm on the right.';
      enableBtn.textContent = `Enable Daily ${state.reminderTime} Push`;
      testBtn.disabled = true;
      testBtn.textContent = 'Send Test Reminder Now';
      disableBtn.classList.add('hidden');
      navDot.classList.add('hidden');
      statRem.textContent = `${state.reminderTime} (set up)`;
      todaySum.textContent = `Set up daily ${state.reminderTime} push notifications or download the 1-tap .ics calendar alarm (runs through ${state.reminderEndDate}).`;
    }
    updateIcsLinks();
  }

  async function syncSessionsToServer() {
    if (!serverConfig) return;
    try {
      await fetch('/api/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientId: state.clientId, completedDates: state.sessions })
      });
    } catch {}
  }

  async function initPushAndSW() {
    try {
      const cfgResp = await fetch('/api/config');
      const ct = cfgResp.headers.get('content-type') || '';
      if (cfgResp.ok && ct.includes('application/json')) {
        serverConfig = await cfgResp.json();
      }
    } catch {}

    if ('serviceWorker' in navigator) {
      try {
        swRegistration = await navigator.serviceWorker.register('./sw.js');
        if (serverConfig && swRegistration.pushManager) {
          const sub = await swRegistration.pushManager.getSubscription();
          if (sub) {
            pushSubscribed = true;
            const stResp = await fetch(`/api/reminder-status?clientId=${encodeURIComponent(state.clientId)}`);
            if (stResp.ok) {
              const st = await stResp.json();
              if (st.subscribed) {
                state.reminderTime = st.reminderTime || state.reminderTime;
                state.reminderTz = st.timezone || state.reminderTz;
                state.reminderEndDate = st.endDate || state.reminderEndDate;
                saveState();
                populateTimeZones();
              } else {
                await fetch('/api/subscribe', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    clientId: state.clientId,
                    subscription: sub.toJSON(),
                    reminderTime: state.reminderTime,
                    timezone: state.reminderTz,
                    endDate: state.reminderEndDate,
                    completedDates: state.sessions
                  })
                });
              }
            }
          }
        }
      } catch (err) {
        console.warn('[sw] Registration warning:', err.message);
      }
    }
    updateReminderUI();
  }

  async function enableOrUpdatePush() {
    state.reminderTime = document.getElementById('rem-time').value || '18:00';
    state.reminderEndDate = document.getElementById('rem-end-date').value || '2027-07-01';
    state.reminderTz = document.getElementById('rem-tz').value || detectTimeZone();
    saveState();
    updateIcsLinks();

    if (!serverConfig) {
      if ('Notification' in window) {
        const perm = await Notification.requestPermission();
        if (perm === 'granted') {
          showPushFeedback(`In-browser ${state.reminderTime} alert enabled! For guaranteed background alarms on iPhone even when closed, also tap "Download 18:00 Daily .ics" on the right.`, 'ok');
          return;
        }
      }
      showPushFeedback(`Tap "Download 18:00 Daily .ics" to add your daily ${state.reminderTime} alarm through ${state.reminderEndDate} straight into Apple Calendar / Google Calendar.`, 'ok');
      return;
    }

    if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
      showPushFeedback('This browser does not support Web Push (on iPhone, tap Share → Add to Home Screen first). You can use the 1-tap .ics Calendar Alarm right now!', 'warn');
      return;
    }

    const perm = await Notification.requestPermission();
    if (perm !== 'granted') {
      showPushFeedback('Notification permission was denied. Allow notifications in browser settings, or use the .ics Calendar Alarm.', 'warn');
      return;
    }

    try {
      if (!swRegistration) swRegistration = await navigator.serviceWorker.register('./sw.js');
      await navigator.serviceWorker.ready;
      let sub = await swRegistration.pushManager.getSubscription();
      if (!sub) {
        sub = await swRegistration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(serverConfig.vapidPublicKey)
        });
      }
      const resp = await fetch('/api/subscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clientId: state.clientId,
          subscription: sub.toJSON(),
          reminderTime: state.reminderTime,
          timezone: state.reminderTz,
          endDate: state.reminderEndDate,
          completedDates: state.sessions
        })
      });
      const data = await resp.json();
      if (!resp.ok || !data.ok) throw new Error(data.error || 'Subscribe failed');
      pushSubscribed = true;
      updateReminderUI();
      showPushFeedback(`Saved! You'll get a daily reminder at ${state.reminderTime} (${state.reminderTz}) until ${state.reminderEndDate} — skipped automatically on days you finish early.`, 'ok');
    } catch (err) {
      showPushFeedback(`Could not register Web Push (${err.message}). Use the 1-tap .ics Calendar Alarm right now!`, 'warn');
    }
  }

  async function sendTestPush() {
    if (!serverConfig) {
      if ('Notification' in window) {
        const perm = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
        if (perm === 'granted') {
          new Notification('¡Buen Camino! 15-min Spanish time', {
            body: `Daily ${state.reminderTime} reminder active until ${state.reminderEndDate}.`,
            icon: './icon.svg'
          });
          showPushFeedback('Test browser notification sent! Also tap "Download 18:00 Daily .ics" so Apple Calendar alerts you even when the app is closed.', 'ok');
          return;
        }
      }
      showPushFeedback('Browser notifications are disabled — tap "Download 18:00 Daily .ics" to get guaranteed Apple Calendar reminders at 18:00.', 'warn');
      return;
    }

    try {
      const resp = await fetch('/api/test-reminder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientId: state.clientId })
      });
      const data = await resp.json();
      if (!resp.ok || !data.ok) throw new Error(data.error || 'Failed');
      showPushFeedback('Test push sent! You should see a system notification in a moment.', 'ok');
    } catch (err) {
      if ('Notification' in window && Notification.permission === 'granted') {
        new Notification('¡Buen Camino! Local Test Reminder', {
          body: `Daily ${state.reminderTime} reminder active until ${state.reminderEndDate}.`,
          icon: './icon.svg'
        });
        showPushFeedback('Sent a local browser notification! (Push service error: ' + err.message + ')', 'ok');
      } else {
        showPushFeedback('Test push failed: ' + err.message, 'warn');
      }
    }
  }

  async function disablePush() {
    try {
      let endpoint = null;
      if (swRegistration && swRegistration.pushManager) {
        const sub = await swRegistration.pushManager.getSubscription();
        if (sub) {
          endpoint = sub.endpoint;
          await sub.unsubscribe();
        }
      }
      if (serverConfig) {
        await fetch('/api/unsubscribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ clientId: state.clientId, endpoint })
        });
      }
      pushSubscribed = false;
      updateReminderUI();
      showPushFeedback('Web Push reminders disabled. You can re-enable anytime.', 'warn');
    } catch (err) {
      showPushFeedback('Failed to disable push: ' + err.message, 'warn');
    }
  }

  // Local in-browser 18:00 watcher (works whenever app/tab is open, even without push)
  function checkLocal1800Reminder() {
    const { localDate, localTime } = getLocalParts();
    const banner = document.getElementById('daily-nudge-banner');
    const doneToday = state.sessions.includes(localDate);
    const activePeriod = localDate <= state.reminderEndDate;

    if (!activePeriod || doneToday || nudgeDismissedToday) {
      banner.classList.add('hidden');
      return;
    }

    if (localTime >= state.reminderTime) {
      banner.classList.remove('hidden');
      if (
        localTime === state.reminderTime &&
        state.lastLocalNotifiedDate !== localDate &&
        'Notification' in window &&
        Notification.permission === 'granted' &&
        !pushSubscribed
      ) {
        state.lastLocalNotifiedDate = localDate;
        saveState();
        new Notification('¡Buen Camino! 15-min Spanish time', {
          body: `It's ${state.reminderTime} — finish today's 15-minute session (until ${state.reminderEndDate}).`,
          icon: './icon.svg',
          tag: `camino-local-${localDate}`
        });
      }
    } else {
      banner.classList.add('hidden');
    }
  }

  document.getElementById('rem-time').addEventListener('change', (e) => {
    state.reminderTime = e.target.value || '18:00';
    saveState();
    updateReminderUI();
    checkLocal1800Reminder();
  });
  document.getElementById('rem-end-date').addEventListener('change', (e) => {
    state.reminderEndDate = e.target.value || '2027-07-01';
    saveState();
    updateReminderUI();
    checkLocal1800Reminder();
  });
  document.getElementById('rem-tz').addEventListener('change', (e) => {
    state.reminderTz = e.target.value || detectTimeZone();
    saveState();
    updateReminderUI();
    checkLocal1800Reminder();
  });
  document.getElementById('btn-enable-push').addEventListener('click', enableOrUpdatePush);
  document.getElementById('btn-test-push').addEventListener('click', sendTestPush);
  document.getElementById('btn-disable-push').addEventListener('click', disablePush);
  document.getElementById('nudge-dismiss-btn').addEventListener('click', () => {
    nudgeDismissedToday = true;
    document.getElementById('daily-nudge-banner').classList.add('hidden');
  });
  document.getElementById('nudge-start-btn').addEventListener('click', () => {
    setTab('today');
    if (!timerInterval) document.getElementById('timer-toggle').click();
    document.getElementById('daily-nudge-banner').classList.add('hidden');
  });

  // ---------- Daily Guided Curriculum (187 Days · Flexible 1–3 Sessions/Day + 00:00 Reset) ----------
  const MAX_SESSIONS_PER_DAY = 3;
  let viewingDayOffset = 0;
  let lastRenderedDate = todayISO();

  function getSessionsCountForDate(isoDate) {
    return state.sessions.filter(d => d === isoDate).length;
  }

  function getTodayDayNumber() {
    const today = todayISO();
    const doneToday = getSessionsCountForDate(today);
    const totalDone = state.sessions.length;
    if (doneToday >= MAX_SESSIONS_PER_DAY) {
      return Math.max(1, totalDone);
    }
    return totalDone + 1;
  }

  function getLessonForDay(dayNum) {
    const safeDay = Math.max(1, dayNum);
    if (safeDay <= DAILY_LESSONS.length) {
      return DAILY_LESSONS[safeDay - 1];
    }
    const cycleIdx = safeDay - DAILY_LESSONS.length - 1;
    const scenarioIdx = cycleIdx % SCENARIOS.length;
    const priority = [
      ...CARDS.filter(c => state.ratings[c.id] === 'again'),
      ...CARDS.filter(c => state.ratings[c.id] === 'good'),
      ...CARDS.filter(c => !state.ratings[c.id]),
      ...CARDS.filter(c => state.ratings[c.id] === 'mastered')
    ];
    const start = (cycleIdx * 4) % Math.max(1, priority.length);
    const picked = [];
    for (let i = 0; i < 4 && i < priority.length; i++) {
      picked.push(priority[(start + i) % priority.length].id);
    }
    const sc = SCENARIOS[scenarioIdx];
    return {
      day: safeDay,
      title: `Daily Mastery Cycle #${cycleIdx + 1} · ${sc.title}`,
      cat: 'review',
      scenarioIdx,
      cardIds: picked,
      tip: `Mastery phase! Say these 4 phrases aloud before tapping Listen, then run "${sc.title}" with Beginner Help OFF (Challenge Mode).`
    };
  }

  function markSessionDoneForDate(isoDate) {
    if (getSessionsCountForDate(isoDate) >= MAX_SESSIONS_PER_DAY) return false;
    const completedDayNum = state.sessions.length + 1;
    const completedNewCards = getTodayNewCards(completedDayNum);
    state.sessions.push(isoDate);
    state.sessions.sort();
    viewingDayOffset = 0;
    // Auto-queue the completed session's phrases & prioritized new words into Review Deck!
    const completedLesson = getLessonForDay(completedDayNum);
    completedLesson.cardIds.forEach(id => {
      if (!state.ratings[id]) state.ratings[id] = 'good';
    });
    completedNewCards.forEach(c => {
      if (!state.ratings[c.id]) state.ratings[c.id] = 'good';
    });
    return true;
  }

  function undoLastTodaySession() {
    const today = todayISO();
    const lastIdx = state.sessions.lastIndexOf(today);
    if (lastIdx === -1) return false;
    state.sessions.splice(lastIdx, 1);
    viewingDayOffset = 0;
    return true;
  }

  // ---------- Stats & Header ----------
  function updateStats() {
    const today = todayISO();
    const target = new Date(`${state.reminderEndDate || '2027-07-01'}T00:00:00Z`);
    const nowDay = new Date(`${today}T00:00:00Z`);
    const days = Math.max(0, Math.round((target - nowDay) / 86400000));
    document.getElementById('stat-days-left').textContent = days > 0 ? `${days} days` : '¡Buen Camino!';

    const totalSessions = state.sessions.length;
    document.getElementById('stat-sessions').textContent = `${totalSessions} / ${DAILY_LESSONS.length}`;

    const mastered = Object.values(state.ratings).filter(r => r === 'mastered').length;
    document.getElementById('stat-mastered').textContent = `${mastered} / ${CARDS.length}`;

    const totalWeeks = PLAN_MONTHS.reduce((sum, m) => sum + m.weeks.length, 0);
    const doneWeeks = Object.values(state.completedWeeks).filter(Boolean).length;
    const pct = Math.round((doneWeeks / totalWeeks) * 100);
    document.getElementById('plan-pct').textContent = `${pct}% (${doneWeeks}/${totalWeeks})`;
    document.getElementById('plan-bar').style.width = `${pct}%`;

    const reviewCount = CARDS.filter(c => state.ratings[c.id] === 'again' || state.ratings[c.id] === 'good').length;
    const hintEl = document.getElementById('today-review-hint');
    hintEl.textContent = reviewCount > 0
      ? `${reviewCount} ${reviewCount === 1 ? 'phrase' : 'phrases'} waiting in Review Deck`
      : 'No review cards queued yet — completing Day 1 automatically queues them for review!';

    const doneToday = getSessionsCountForDate(today);
    const atCap = doneToday >= MAX_SESSIONS_PER_DAY;
    const activeDayNum = getTodayDayNumber();
    const remainingToday = Math.max(0, MAX_SESSIONS_PER_DAY - doneToday);

    const quotaBadge = document.getElementById('today-quota-badge');
    quotaBadge.textContent = `${doneToday} / ${MAX_SESSIONS_PER_DAY} today`;
    quotaBadge.className = atCap
      ? 'badge badge-success'
      : doneToday > 0
        ? 'badge badge-accent'
        : 'badge';

    const todayBtn = document.getElementById('mark-today-btn');
    const undoBtn = document.getElementById('undo-today-btn');
    const doneBanner = document.getElementById('today-done-banner');
    const doneText = document.getElementById('today-done-text');
    const previewNextBtn = document.getElementById('btn-preview-next-day');

    if (doneToday > 0) {
      undoBtn.textContent = `Undo Day ${totalSessions}`;
      undoBtn.classList.remove('hidden');
    } else {
      undoBtn.classList.add('hidden');
    }

    if (atCap) {
      todayBtn.textContent = `✓ Daily Max (${MAX_SESSIONS_PER_DAY}/${MAX_SESSIONS_PER_DAY})`;
      todayBtn.className = 'btn btn-success';
      todayBtn.disabled = true;
      doneText.textContent = `✓ ${MAX_SESSIONS_PER_DAY}/${MAX_SESSIONS_PER_DAY} daily max reached! Awesome pace — Day ${activeDayNum + 1} unlocks automatically at 00:00 (${state.reminderTz}).`;
      previewNextBtn.textContent = `Preview Day ${activeDayNum + 1} →`;
      previewNextBtn.classList.remove('hidden');
      doneBanner.classList.remove('hidden');
    } else if (doneToday > 0) {
      todayBtn.textContent = `Mark Day ${activeDayNum} Complete`;
      todayBtn.className = 'btn btn-primary';
      todayBtn.disabled = false;
      doneText.textContent = `✓ ${doneToday} of ${MAX_SESSIONS_PER_DAY} sessions done today (Day ${totalSessions} complete)! Today's goal is met — stop anytime or do ${remainingToday} more ${remainingToday === 1 ? 'session' : 'sessions'} to get ahead.`;
      previewNextBtn.classList.add('hidden');
      doneBanner.classList.remove('hidden');
    } else {
      todayBtn.textContent = `Mark Day ${activeDayNum} Complete`;
      todayBtn.className = 'btn btn-primary';
      todayBtn.disabled = false;
      previewNextBtn.classList.add('hidden');
      doneBanner.classList.add('hidden');
    }

    renderDailyLesson();
    checkLocal1800Reminder();
  }

  // ---------- 15-Minute Timer ----------
  function renderTimer() {
    const m = Math.floor(timerLeft / 60);
    const s = timerLeft % 60;
    document.getElementById('timer-display').textContent = `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    const phaseEl = document.getElementById('timer-phase');
    if (timerLeft === 0) phaseEl.textContent = '¡Bien hecho! Session done';
    else if (timerLeft === TIMER_TOTAL) phaseEl.textContent = '15m Daily Session';
    else if (timerLeft > 600) phaseEl.textContent = 'Block 1/3: Review';
    else if (timerLeft > 300) phaseEl.textContent = 'Block 2/3: New Phrases';
    else phaseEl.textContent = 'Block 3/3: Role-Play';
  }

  document.getElementById('timer-toggle').addEventListener('click', () => {
    const btn = document.getElementById('timer-toggle');
    if (timerInterval) {
      clearInterval(timerInterval);
      timerInterval = null;
      btn.textContent = 'Resume';
    } else {
      if (timerLeft === 0) timerLeft = TIMER_TOTAL;
      btn.textContent = 'Pause';
      timerInterval = setInterval(() => {
        timerLeft = Math.max(0, timerLeft - 1);
        renderTimer();
        if (timerLeft === 0) {
          clearInterval(timerInterval);
          timerInterval = null;
          btn.textContent = 'Start';
          if (markSessionDoneForDate(todayISO())) {
            saveState();
            renderCategoryChips();
            updateStats();
            syncSessionsToServer();
          }
        }
      }, 1000);
    }
  });

  document.getElementById('timer-reset').addEventListener('click', () => {
    if (timerInterval) clearInterval(timerInterval);
    timerInterval = null;
    timerLeft = TIMER_TOTAL;
    document.getElementById('timer-toggle').textContent = 'Start';
    renderTimer();
  });

  // ---------- Tabs ----------
  function setTab(tab) {
    activeTab = tab;
    document.querySelectorAll('.tab-btn').forEach(btn => {
      const active = btn.dataset.tab === tab;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    });
    document.querySelectorAll('.tab-panel').forEach(p => {
      p.classList.toggle('hidden', p.id !== `tab-${tab}`);
    });
  }

  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => setTab(btn.dataset.tab));
  });

  document.querySelectorAll('[data-jump]').forEach(btn => {
    btn.addEventListener('click', () => {
      const [tab, cat] = btn.dataset.jump.split(':');
      if (cat) {
        activeCat = cat;
        cardIndex = 0;
        listView = false;
        renderCategoryChips();
        buildDeck();
      }
      setTab(tab);
    });
  });

  document.getElementById('mark-today-btn').addEventListener('click', () => {
    if (markSessionDoneForDate(todayISO())) {
      saveState();
      renderCategoryChips();
      updateStats();
      syncSessionsToServer();
    }
  });

  document.getElementById('undo-today-btn').addEventListener('click', () => {
    if (undoLastTodaySession()) {
      saveState();
      renderCategoryChips();
      updateStats();
      syncSessionsToServer();
    }
  });

  // ---------- Dynamic Daily Lesson Renderer ----------
  function renderDailyLesson() {
    const todayNum = getTodayDayNumber();
    const displayNum = Math.max(1, todayNum + viewingDayOffset);
    const lesson = getLessonForDay(displayNum);
    const sc = SCENARIOS[lesson.scenarioIdx] || SCENARIOS[0];
    const isPreview = displayNum > todayNum;
    const isPast = displayNum < todayNum;
    const atCap = getSessionsCountForDate(todayISO()) >= MAX_SESSIONS_PER_DAY;

    document.getElementById('today-heading').textContent = `Day ${todayNum} of ${DAILY_LESSONS.length} · Your 15-Minute Session`;
    const badge = document.getElementById('today-day-badge');
    if (isPreview) {
      badge.textContent = `Previewing Day ${displayNum}`;
      badge.className = 'badge badge-warning';
    } else if (isPast) {
      badge.textContent = `Reviewing Day ${displayNum}`;
      badge.className = 'badge';
    } else {
      badge.textContent = atCap ? `Done: Day ${todayNum}` : `Current: Day ${todayNum}`;
      badge.className = atCap ? 'badge badge-success' : 'badge badge-accent';
    }

    document.getElementById('daily-lesson-title').textContent = `Day ${displayNum}: ${lesson.title}`;
    document.getElementById('daily-lesson-desc').textContent = isPreview
      ? `Preview of Day ${displayNum} (auto-unlocks at 00:00 once you finish Day ${displayNum - 1}).`
      : 'Native Castilian Spanish MP3 recordings (tap 🐢 Slow first, then 🔊 Listen).';
    document.getElementById('daily-lesson-tip').textContent = `Coach tip: ${lesson.tip}`;

    // Dynamic Block 2 & Block 3 shortcuts matched to this day's lesson
    const todayNewCards = getTodayNewCards(displayNum);
    const freshNewCount = todayNewCards.filter(c => !state.ratings[c.id]).length;
    document.getElementById('today-block2-title').textContent = freshNewCount > 0
      ? `Learn ${freshNewCount} New ${freshNewCount === 1 ? 'Word' : 'Words'} (Day ${displayNum})`
      : `Practice ${todayNewCards.length} Phrases (Day ${displayNum})`;
    const b2Desc = document.getElementById('today-block2-desc');
    if (b2Desc) {
      b2Desc.textContent = freshNewCount > 0
        ? `Prioritizes ${freshNewCount} brand-new words for Day ${displayNum} ahead of old, Learning, or Again cards. Tap 🐢 Slow, then 🔊 Listen.`
        : 'All 329 phrases rated! Tap 🐢 Slow, then 🔊 Listen to sharpen pronunciation.';
    }
    const b2Btn = document.getElementById('today-block2-btn');
    b2Btn.textContent = freshNewCount > 0
      ? `Open Today's ${freshNewCount} New Words →`
      : `Open Day ${displayNum} Flashcards →`;
    b2Btn.onclick = () => {
      activeCat = 'today-new';
      cardIndex = 0;
      isFlipped = false;
      listView = false;
      renderCategoryChips();
      buildDeck();
      setTab('cards');
    };

    document.getElementById('today-block3-title').textContent = `Day ${displayNum} Live Dialogue`;
    document.getElementById('today-block3-desc').textContent = `Fresh ${lesson.cardIds.length}-step conversation practicing Day ${displayNum}'s exact phrases with native audio.`;
    const b3Btn = document.getElementById('today-block3-btn');
    b3Btn.textContent = `Start Day ${displayNum} Dialogue →`;
    b3Btn.onclick = () => {
      activeScenarioIdx = 0;
      scStep = 0;
      renderScenarioChips();
      renderScenario();
      setTab('roleplay');
    };

    // Keep Flashcards' "★ Today's New" deck synced whenever the displayed day changes
    if (lastTodayNewDay !== displayNum) {
      lastTodayNewDay = displayNum;
      if (typeof renderCategoryChips === 'function') renderCategoryChips();
      if (activeCat === 'today-new' && typeof buildDeck === 'function') {
        cardIndex = 0;
        isFlipped = false;
        buildDeck();
      }
    }

    // Keep Role-Play's "★ Day N" chip & live dialogue synced whenever day changes
    if (typeof renderScenarioChips === 'function') {
      if (lastDailyScenarioDay !== displayNum) {
        lastDailyScenarioDay = displayNum;
        if (activeScenarioIdx === 0) scStep = 0;
      }
      renderScenarioChips();
      renderScenario();
    }

    // Prev / Back to Today / Next controls
    document.getElementById('btn-day-prev').disabled = displayNum <= 1;
    document.getElementById('btn-day-today').classList.toggle('hidden', viewingDayOffset === 0);

    const items = lesson.cardIds.map(id => CARDS.find(c => c.id === id)).filter(Boolean);
    const container = document.getElementById('day1-list');
    container.innerHTML = items.map(c => `
      <div class="phrase-row">
        <div class="phrase-main">
          <div class="phrase-es">${escapeHtml(c.es)}</div>
          <div class="phrase-phon">${escapeHtml(c.phon)}</div>
          <div class="phrase-en">${escapeHtml(c.en)}</div>
        </div>
        <div class="audio-actions">
          <button type="button" data-say="${escapeHtml(c.es)}" data-lang="${c.lang}" data-rate="0.72" class="btn btn-soft btn-sm" title="Slow">🐢</button>
          <button type="button" data-say="${escapeHtml(c.es)}" data-lang="${c.lang}" data-rate="1" class="btn btn-soft btn-sm" title="Listen">🔊</button>
        </div>
      </div>
    `).join('');
    container.querySelectorAll('[data-say]').forEach(btn => {
      btn.addEventListener('click', () => speak(btn.dataset.say, btn.dataset.lang, parseFloat(btn.dataset.rate)));
    });
  }

  document.getElementById('btn-day-prev').addEventListener('click', () => {
    const todayNum = getTodayDayNumber();
    if (todayNum + viewingDayOffset > 1) {
      viewingDayOffset -= 1;
      renderDailyLesson();
    }
  });
  document.getElementById('btn-day-next').addEventListener('click', () => {
    viewingDayOffset += 1;
    renderDailyLesson();
  });
  document.getElementById('btn-day-today').addEventListener('click', () => {
    viewingDayOffset = 0;
    renderDailyLesson();
  });
  document.getElementById('btn-preview-next-day').addEventListener('click', () => {
    viewingDayOffset = 1;
    renderDailyLesson();
    document.getElementById('daily-lesson-title').scrollIntoView({ behavior: 'smooth', block: 'center' });
  });

  // Live 00:00 midnight rollover detector (no manual page refresh needed!)
  function checkMidnightRollover() {
    const nowDate = todayISO();
    if (nowDate !== lastRenderedDate) {
      lastRenderedDate = nowDate;
      viewingDayOffset = 0;
      nudgeDismissedToday = false;
      updateStats();
      updateReminderUI();
    }
  }
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      checkMidnightRollover();
      checkLocal1800Reminder();
    }
  });

  // ---------- Flashcards ----------
  function cardPriorityRank(card) {
    const r = state.ratings[card.id];
    if (!r) return 0;             // New (unrated) FIRST
    if (r === 'again') return 1;  // Review Again
    if (r === 'good') return 2;   // Learning
    return 3;                     // Mastered last
  }

  function getTodayNewCards(dayNum) {
    const resolvedDay = dayNum || Math.max(1, getTodayDayNumber() + viewingDayOffset);
    const lesson = getLessonForDay(resolvedDay);
    const targetCount = Math.min(5, Math.max(3, (lesson.cardIds || []).length));
    const picked = [];
    const seen = new Set();

    const addIfNew = (card) => {
      if (!card || seen.has(card.id) || state.ratings[card.id]) return;
      seen.add(card.id);
      picked.push(card);
    };

    // 1. Strictly New (unrated) cards from today's lesson first
    (lesson.cardIds || []).forEach(id => {
      if (picked.length < targetCount) addIfNew(CARDS.find(c => c.id === id));
    });

    // 2. Top up to 3-5 with strictly New cards from today's topic category
    if (picked.length < targetCount && lesson.cat && lesson.cat !== 'review' && lesson.cat !== 'all') {
      CARDS.forEach(c => {
        if (picked.length < targetCount && c.cat === lesson.cat) addIfNew(c);
      });
    }

    // 3. Top up to 3-5 with the next strictly New cards in curriculum order
    if (picked.length < targetCount) {
      CARDS.forEach(c => {
        if (picked.length < targetCount) addIfNew(c);
      });
    }

    // 4. Fallback only if all 329 phrases have already been rated
    if (picked.length === 0) {
      (lesson.cardIds || []).forEach(id => {
        const c = CARDS.find(x => x.id === id);
        if (c && !seen.has(c.id) && picked.length < targetCount) {
          seen.add(c.id);
          picked.push(c);
        }
      });
    }

    return picked;
  }

  function renderCategoryChips() {
    const wrap = document.getElementById('cat-chips');
    const todayNewCount = getTodayNewCards().length;
    const chipList = [{ id: 'today-new', label: "★ Today's New" }, ...CATEGORIES];
    wrap.innerHTML = chipList.map(cat => {
      const active = cat.id === activeCat;
      const count = cat.id === 'today-new'
        ? todayNewCount
        : cat.id === 'all'
          ? CARDS.length
          : cat.id === 'review'
            ? CARDS.filter(c => state.ratings[c.id] === 'again' || state.ratings[c.id] === 'good').length
            : CARDS.filter(c => c.cat === cat.id).length;
      return `<button type="button" data-cat="${cat.id}" class="chip ${active ? 'active' : ''}">${escapeHtml(cat.label)} (${count})</button>`;
    }).join('');
    wrap.querySelectorAll('[data-cat]').forEach(btn => {
      btn.addEventListener('click', () => {
        activeCat = btn.dataset.cat;
        cardIndex = 0;
        isFlipped = false;
        renderCategoryChips();
        buildDeck();
      });
    });
  }

  function buildDeck() {
    const q = searchQuery.trim().toLowerCase();
    const base = activeCat === 'today-new'
      ? getTodayNewCards()
      : activeCat === 'all'
        ? CARDS.slice()
        : activeCat === 'review'
          ? CARDS.filter(c => state.ratings[c.id] === 'again' || state.ratings[c.id] === 'good')
          : CARDS.filter(c => c.cat === activeCat);

    filteredDeck = base
      .filter(c => {
        if (!q) return true;
        return c.es.toLowerCase().includes(q) || c.en.toLowerCase().includes(q) || c.tip.toLowerCase().includes(q);
      })
      .sort((a, b) => cardPriorityRank(a) - cardPriorityRank(b));

    if (cardIndex >= filteredDeck.length) cardIndex = 0;
    renderCardView();
  }

  function statusMeta(r) {
    if (r === 'mastered') return { label: 'Mastered', cls: 'badge badge-success' };
    if (r === 'good') return { label: 'Learning', cls: 'badge badge-warning' };
    if (r === 'again') return { label: 'Review Again', cls: 'badge badge-danger' };
    return { label: 'New', cls: 'badge' };
  }

  function syncFlipView() {
    document.getElementById('card-front').classList.toggle('hidden', isFlipped);
    document.getElementById('card-back').classList.toggle('hidden', !isFlipped);
  }

  function renderCardView() {
    const stage = document.getElementById('card-stage');
    const list = document.getElementById('card-list-view');
    document.getElementById('toggle-list-btn').textContent = listView ? 'Card view' : 'List view';

    if (filteredDeck.length === 0) {
      document.getElementById('deck-counter').textContent = '0 cards';
      stage.classList.add('hidden');
      list.classList.remove('hidden');
      list.innerHTML = `<p class="section-desc" style="text-align:center; padding:12px 0;">${
        activeCat === 'review'
          ? 'Nothing due for review yet! Mark cards "Again" or add phrases at the end of a Role-Play.'
          : 'No phrases match your search.'
      }</p>`;
      return;
    }

    document.getElementById('deck-counter').textContent = listView
      ? `${filteredDeck.length} phrases`
      : `Card ${cardIndex + 1} of ${filteredDeck.length}`;

    if (listView) {
      stage.classList.add('hidden');
      list.classList.remove('hidden');
      list.innerHTML = `<div class="phrase-list">` + filteredDeck.map(c => {
        const st = statusMeta(state.ratings[c.id]);
        return `
          <div class="phrase-row">
            <div class="phrase-main">
              <div style="display:flex; flex-wrap:wrap; align-items:center; gap:8px;">
                <span class="phrase-es">${escapeHtml(c.es)}</span>
                <span class="${st.cls}">${st.label}</span>
              </div>
              <div class="phrase-phon">${escapeHtml(c.phon)}</div>
              <div class="phrase-en">${escapeHtml(c.en)}</div>
              <div class="phrase-tip">${escapeHtml(c.tip)}</div>
            </div>
            <div class="audio-actions">
              <button type="button" data-say="${escapeHtml(c.es)}" data-lang="${c.lang}" data-rate="0.72" class="btn btn-soft btn-sm">🐢</button>
              <button type="button" data-say="${escapeHtml(c.es)}" data-lang="${c.lang}" data-rate="1" class="btn btn-soft btn-sm">🔊</button>
            </div>
          </div>
        `;
      }).join('') + `</div>`;
      list.querySelectorAll('[data-say]').forEach(btn => {
        btn.addEventListener('click', () => speak(btn.dataset.say, btn.dataset.lang, parseFloat(btn.dataset.rate)));
      });
      return;
    }

    stage.classList.remove('hidden');
    list.classList.add('hidden');

    const c = filteredDeck[cardIndex];
    const catLabel = CATEGORIES.find(x => x.id === c.cat)?.label || c.cat;
    const st = statusMeta(state.ratings[c.id]);

    syncFlipView();
    document.getElementById('card-cat-badge').textContent = catLabel;
    const stBadge = document.getElementById('card-status-badge');
    stBadge.textContent = st.label;
    stBadge.className = st.cls;

    document.getElementById('card-es').textContent = c.es;
    document.getElementById('card-phon').textContent = c.phon;
    document.getElementById('card-literal').textContent = c.lit ? `Literally: "${c.lit}"` : '';
    document.getElementById('card-back-es').textContent = c.es;
    document.getElementById('card-en').textContent = c.en;
    document.getElementById('card-tip').textContent = c.tip;
  }

  document.getElementById('flip-card').addEventListener('click', (e) => {
    if (e.target.closest('button')) return;
    isFlipped = !isFlipped;
    syncFlipView();
  });
  document.getElementById('flip-card').addEventListener('keydown', (e) => {
    if (e.key === ' ' || e.key === 'Enter') {
      e.preventDefault();
      isFlipped = !isFlipped;
      syncFlipView();
    }
  });
  document.getElementById('btn-speak').addEventListener('click', (e) => {
    e.stopPropagation();
    const c = filteredDeck[cardIndex];
    if (c) speak(c.es, c.lang, 1);
  });
  document.getElementById('btn-speak-slow').addEventListener('click', (e) => {
    e.stopPropagation();
    const c = filteredDeck[cardIndex];
    if (c) speak(c.es, c.lang, 0.72);
  });
  document.getElementById('btn-speak-back').addEventListener('click', (e) => {
    e.stopPropagation();
    const c = filteredDeck[cardIndex];
    if (c) speak(c.es, c.lang, 0.95);
  });
  document.getElementById('prev-card').addEventListener('click', () => {
    if (!filteredDeck.length) return;
    cardIndex = (cardIndex - 1 + filteredDeck.length) % filteredDeck.length;
    isFlipped = false;
    renderCardView();
  });
  document.getElementById('next-card').addEventListener('click', () => {
    if (!filteredDeck.length) return;
    cardIndex = (cardIndex + 1) % filteredDeck.length;
    isFlipped = false;
    renderCardView();
  });
  document.getElementById('shuffle-cards').addEventListener('click', () => {
    for (let i = filteredDeck.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [filteredDeck[i], filteredDeck[j]] = [filteredDeck[j], filteredDeck[i]];
    }
    cardIndex = 0;
    isFlipped = false;
    renderCardView();
  });
  document.querySelectorAll('.rate-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const c = filteredDeck[cardIndex];
      if (!c) return;
      state.ratings[c.id] = btn.dataset.rate;
      saveState();
      updateStats();
      renderCategoryChips();
      if (activeCat === 'review' && btn.dataset.rate === 'mastered') {
        buildDeck();
      } else {
        cardIndex = (cardIndex + 1) % filteredDeck.length;
        isFlipped = false;
        renderCardView();
      }
    });
  });
  document.getElementById('card-search').addEventListener('input', (e) => {
    searchQuery = e.target.value;
    cardIndex = 0;
    buildDeck();
  });
  document.getElementById('toggle-list-btn').addEventListener('click', () => {
    listView = !listView;
    renderCardView();
  });

  // ---------- Beginner-Friendly Role-Play (Unique Daily Dialogue for ALL 187 Days + 10 Story Scenes) ----------
  let lastDailyScenarioDay = null;

  function buildDailyScenario(dayNum) {
    const lesson = getLessonForDay(dayNum);
    const targetCards = (lesson.cardIds || []).map(id => CARDS.find(c => c.id === id)).filter(Boolean);
    const steps = targetCards.map((card, stepIdx) => {
      const prompt = (CARD_PROMPTS && CARD_PROMPTS[card.id]) || {
        speaker: 'Local on the Camino',
        lang: card.lang || 'es-ES',
        es: '¡Hola! ¡Buen Camino! ¿En qué te puedo ayudar?',
        phon: 'OH-lah! bwehn kah-MEE-noh! ehn keh teh PWEH-doh ah-yoo-DAHR?',
        en: 'Hi! Buen Camino! How can I help you?',
        keywords: [{ es: 'ayudar', en: 'help' }]
      };

      // Pick 2 distinct distractors from OTHER categories (deterministic per day + step)
      const otherPool = CARDS.filter(x => x.id !== card.id && x.cat !== card.cat && x.lang === card.lang);
      const fallbackPool = CARDS.filter(x => x.id !== card.id);
      const pool = otherPool.length >= 2 ? otherPool : fallbackPool;
      const seed = (dayNum * 37 + stepIdx * 13) % pool.length;
      const d1 = pool[seed];
      const d2 = pool[(seed + 19) % pool.length === seed ? (seed + 1) % pool.length : (seed + 19) % pool.length];

      const rawChoices = [
        {
          text: card.es,
          phon: card.phon,
          en: card.en,
          lang: card.lang || 'es-ES',
          ok: true,
          why: card.tip
        },
        {
          text: d1.es,
          phon: d1.phon,
          en: d1.en,
          lang: d1.lang || 'es-ES',
          ok: false,
          why: `That means "${d1.en}". Look for the Day ${dayNum} phrase that means "${card.en}".`
        },
        {
          text: d2.es,
          phon: d2.phon,
          en: d2.en,
          lang: d2.lang || 'es-ES',
          ok: false,
          why: `That means "${d2.en}". Try the phrase for "${card.en}" instead!`
        }
      ];

      // Deterministic shuffle so correct option isn't always first
      const pos = (dayNum + stepIdx * 2) % 3;
      const ordered = [];
      if (pos === 0) ordered.push(rawChoices[0], rawChoices[1], rawChoices[2]);
      else if (pos === 1) ordered.push(rawChoices[1], rawChoices[0], rawChoices[2]);
      else ordered.push(rawChoices[1], rawChoices[2], rawChoices[0]);

      return {
        speaker: prompt.speaker,
        lang: prompt.lang || card.lang || 'es-ES',
        es: prompt.es,
        phon: prompt.phon,
        en: prompt.en,
        keywords: prompt.keywords || [],
        choices: ordered
      };
    });

    const shortTitle = lesson.title.replace(/\s*\(Week \d+ · Lesson \d+\)/, '');
    return {
      id: `daily-day-${dayNum}`,
      isDaily: true,
      dayNum,
      title: `Day ${dayNum}: ${shortTitle}`,
      chipLabel: `★ Day ${dayNum}`,
      level: `Day ${dayNum} Live`,
      when: 'Updates Every Session',
      context: `Custom dialogue built specifically for Day ${dayNum}'s ${targetCards.length} phrases.`,
      goal: `Goal: Practice all ${targetCards.length} phrases from Day ${dayNum} in real Camino exchanges.`,
      prepCards: targetCards.map(x => x.id),
      steps
    };
  }

  function getAllScenarios() {
    const activeDisplayDay = Math.max(1, getTodayDayNumber() + viewingDayOffset);
    return [buildDailyScenario(activeDisplayDay), ...SCENARIOS];
  }

  function syncHelpToggle() {
    const btn = document.getElementById('rp-help-toggle');
    btn.textContent = state.rpHelp ? 'Beginner Help: ON' : 'Beginner Help: OFF (Challenge)';
    btn.className = state.rpHelp ? 'btn btn-soft btn-sm' : 'btn btn-sm';
  }

  function queueCardsForReview(cardIds) {
    let added = 0;
    (cardIds || []).forEach(id => {
      if (state.ratings[id] !== 'again' && state.ratings[id] !== 'good') {
        state.ratings[id] = 'again';
        added += 1;
      }
    });
    saveState();
    updateStats();
    renderCategoryChips();
    if (activeCat === 'review') buildDeck();
    return added;
  }

  function renderScenarioChips() {
    const all = getAllScenarios();
    if (activeScenarioIdx >= all.length) activeScenarioIdx = 0;
    const wrap = document.getElementById('scenario-chips');
    wrap.innerHTML = all.map((sc, i) => `
      <button type="button" data-sc="${i}" class="chip ${i === activeScenarioIdx ? 'active' : ''}">${
        sc.isDaily ? escapeHtml(`${sc.chipLabel}: ${sc.title.replace(/^Day \d+:\s*/, '')}`) : escapeHtml(`${sc.level}: ${sc.title}`)
      }</button>
    `).join('');
    wrap.querySelectorAll('[data-sc]').forEach(btn => {
      btn.addEventListener('click', () => {
        activeScenarioIdx = Number(btn.dataset.sc);
        scStep = 0;
        renderScenarioChips();
        renderScenario();
      });
    });
  }

  function renderPrepList(sc) {
    const prepList = document.getElementById('sc-prep-list');
    const cards = (sc.prepCards || []).map(id => CARDS.find(c => c.id === id)).filter(Boolean);
    prepList.innerHTML = cards.map(c => `
      <div class="phrase-row">
        <div class="phrase-main">
          <div class="phrase-es">${escapeHtml(c.es)}</div>
          <div class="phrase-phon">${escapeHtml(c.phon)}</div>
          <div class="phrase-en">${escapeHtml(c.en)}</div>
        </div>
        <div class="audio-actions">
          <button type="button" data-prep-say="${escapeHtml(c.es)}" data-lang="${c.lang}" data-rate="0.72" class="btn btn-soft btn-sm">🐢</button>
          <button type="button" data-prep-say="${escapeHtml(c.es)}" data-lang="${c.lang}" data-rate="1" class="btn btn-soft btn-sm">🔊</button>
        </div>
      </div>
    `).join('') + `
      <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; padding-top:10px; border-top:1px solid var(--border-soft);">
        <span style="color:var(--ink-muted);">Revise these tomorrow?</span>
        <button type="button" id="sc-prep-save" class="btn btn-soft btn-sm">+ Save to Review</button>
      </div>
    `;
    prepList.querySelectorAll('[data-prep-say]').forEach(btn => {
      btn.addEventListener('click', () => speak(btn.dataset.prepSay, btn.dataset.lang, parseFloat(btn.dataset.rate)));
    });
    const saveBtn = document.getElementById('sc-prep-save');
    if (saveBtn) {
      saveBtn.addEventListener('click', () => {
        const added = queueCardsForReview(sc.prepCards);
        saveBtn.textContent = added > 0 ? `✓ Added ${added} to Review!` : '✓ Already in Review';
        saveBtn.className = 'btn btn-success btn-sm';
      });
    }
  }

  function renderScenario() {
    syncHelpToggle();
    const all = getAllScenarios();
    const sc = all[activeScenarioIdx] || all[0];
    document.getElementById('sc-title').textContent = sc.title;
    document.getElementById('sc-level-badge').textContent = `${sc.level} · ${sc.when}`;
    document.getElementById('sc-context').textContent = sc.context;
    document.getElementById('sc-goal').textContent = sc.goal || '';

    renderPrepList(sc);
    const prepWrap = document.getElementById('sc-prep-wrap');
    if (prepWrap && scStep === 0 && state.rpHelp && (sc.level === 'Starter' || sc.isDaily)) {
      prepWrap.open = sc.level === 'Starter';
    }

    const fb = document.getElementById('sc-feedback');
    const nextBtn = document.getElementById('sc-next');
    fb.classList.add('hidden');
    nextBtn.classList.add('hidden');

    if (scStep >= sc.steps.length) {
      document.getElementById('sc-progress').textContent = 'Complete!';
      const cards = (sc.prepCards || []).map(id => CARDS.find(c => c.id === id)).filter(Boolean);
      const canFinishDaily = sc.isDaily && getSessionsCountForDate(todayISO()) < MAX_SESSIONS_PER_DAY;
      document.getElementById('sc-transcript').innerHTML = `
        <div class="feedback-box ok" style="display:flex; flex-direction:column; gap:12px;">
          <div style="text-align:center;">
            <strong style="font-size:0.98rem;">¡Buen trabajo! ${sc.isDaily ? `Day ${sc.dayNum} Dialogue` : 'Scenario'} complete.</strong>
            <p class="section-desc">Add these phrases to tomorrow's 5-minute revision, or mark Day ${sc.dayNum || getTodayDayNumber()} complete to unlock the next dialogue!</p>
          </div>
          <div class="phrase-list">
            ${cards.map(c => `
              <div class="phrase-row">
                <div class="phrase-main"><strong>${escapeHtml(c.es)}</strong> — <span style="color:var(--ink-muted);">${escapeHtml(c.en)}</span></div>
                <button type="button" data-done-say="${escapeHtml(c.es)}" data-lang="${c.lang}" class="btn btn-soft btn-sm">🔊</button>
              </div>
            `).join('')}
          </div>
          <div style="display:flex; flex-wrap:wrap; justify-content:center; gap:8px;">
            ${canFinishDaily ? `<button type="button" id="sc-complete-day" class="btn btn-primary btn-sm">✓ Mark Day ${getTodayDayNumber()} Complete</button>` : ''}
            <button type="button" id="sc-add-review" class="btn ${canFinishDaily ? 'btn-soft' : 'btn-primary'} btn-sm">+ Add ${cards.length} Phrases to Review</button>
            <button type="button" id="sc-open-review" class="btn btn-sm">Open Review Deck →</button>
          </div>
        </div>
      `;
      document.getElementById('sc-choices').innerHTML = '';
      document.getElementById('sc-transcript').querySelectorAll('[data-done-say]').forEach(btn => {
        btn.addEventListener('click', () => speak(btn.dataset.doneSay, btn.dataset.lang, 0.92));
      });
      const doneDayBtn = document.getElementById('sc-complete-day');
      if (doneDayBtn) {
        doneDayBtn.addEventListener('click', () => {
          if (markSessionDoneForDate(todayISO())) {
            saveState();
            renderCategoryChips();
            updateStats();
            syncSessionsToServer();
            setTab('today');
          }
        });
      }
      document.getElementById('sc-add-review').addEventListener('click', (e) => {
        const added = queueCardsForReview(sc.prepCards);
        e.target.textContent = added > 0 ? `✓ Added ${added} to Tomorrow's Review!` : '✓ All phrases already in Review!';
        e.target.className = 'btn btn-success btn-sm';
      });
      document.getElementById('sc-open-review').addEventListener('click', () => {
        activeCat = 'review';
        cardIndex = 0;
        listView = false;
        renderCategoryChips();
        buildDeck();
        setTab('cards');
      });
      return;
    }

    document.getElementById('sc-progress').textContent = `Step ${scStep + 1} / ${sc.steps.length}`;
    const st = sc.steps[scStep];
    const stLang = st.lang || 'es-ES';
    const isPrompt = st.es.startsWith('(');

    const kwHtml = (state.rpHelp && st.keywords && st.keywords.length) ? `
      <div class="kw-strip">
        <span>Key words to spot:</span>
        ${st.keywords.map(k => `<span class="kw-pill"><strong>${escapeHtml(k.es)}</strong> = ${escapeHtml(k.en)}</span>`).join('')}
      </div>
    ` : '';

    document.getElementById('sc-transcript').innerHTML = `
      <div class="speaker-bubble">
        <div style="display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:8px;">
          <span class="badge badge-accent">${escapeHtml(st.speaker)}</span>
          ${isPrompt ? '' : `
            <div class="audio-actions">
              <button type="button" id="sc-listen-slow" class="btn btn-soft btn-sm">🐢 Slow</button>
              <button type="button" id="sc-listen" class="btn btn-soft btn-sm">🔊 Listen</button>
            </div>
          `}
        </div>
        <div class="speaker-es">${escapeHtml(st.es)}</div>
        ${(state.rpHelp && st.phon) ? `<div class="phrase-phon">${escapeHtml(st.phon)}</div>` : ''}
        ${(state.rpHelp || isPrompt) ? `<div class="phrase-en">${escapeHtml(st.en)}</div>` : `<div class="phrase-en" style="font-style:italic;">Challenge Mode: listen &amp; spot keywords (toggle Beginner Help ON anytime).</div>`}
        ${kwHtml}
      </div>
    `;
    if (!isPrompt) {
      document.getElementById('sc-listen').addEventListener('click', () => speak(st.es, stLang, 0.95));
      document.getElementById('sc-listen-slow').addEventListener('click', () => speak(st.es, stLang, 0.72));
    }

    const choicesEl = document.getElementById('sc-choices');
    choicesEl.innerHTML = `<div class="section-desc">${state.rpHelp ? 'Choose your reply (tap 🔊 to preview the audio first):' : 'Choose your reply:'}</div>` + st.choices.map((ch, idx) => `
      <div class="choice-row">
        <button type="button" data-ch="${idx}" class="choice-card">
          <span class="choice-es">${escapeHtml(ch.text)}</span>
          ${state.rpHelp && ch.phon ? `<span class="choice-phon">${escapeHtml(ch.phon)}</span>` : ''}
          ${state.rpHelp && ch.en ? `<span class="choice-en">${escapeHtml(ch.en)}</span>` : ''}
        </button>
        <button type="button" data-ch-say="${idx}" class="btn btn-soft" title="Hear this option">🔊</button>
      </div>
    `).join('');

    choicesEl.querySelectorAll('[data-ch-say]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const ch = st.choices[Number(btn.dataset.chSay)];
        if (ch) speak(ch.text, ch.lang || 'es-ES', 0.92);
      });
    });

    choicesEl.querySelectorAll('[data-ch]').forEach(btn => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.ch);
        const choice = st.choices[idx];
        fb.classList.remove('hidden');
        if (choice.ok) {
          speak(choice.text, choice.lang || 'es-ES', 0.95);
          fb.className = 'feedback-box ok';
          fb.innerHTML = `<strong>✓ Nice!</strong> ${escapeHtml(choice.why)}${(!state.rpHelp && choice.en) ? `<div style="margin-top:4px; color:var(--ink-muted);">Meaning: <em>${escapeHtml(choice.en)}</em></div>` : ''}`;
          nextBtn.classList.remove('hidden');
          choicesEl.querySelectorAll('[data-ch]').forEach(b => {
            b.disabled = true;
            if (Number(b.dataset.ch) === idx) b.classList.add('is-ok');
            else b.classList.add('is-dim');
          });
        } else {
          fb.className = 'feedback-box warn';
          fb.innerHTML = `<strong>Not quite:</strong> ${escapeHtml(choice.why)}${(!state.rpHelp && choice.en) ? ` <span style="color:var(--ink-muted);">(That meant: "${escapeHtml(choice.en)}")</span>` : ''}`;
          btn.classList.add('is-wrong');
        }
      });
    });
  }

  // ---------- Progress Backup & Restore (Safe across updates & Safari <-> Home Screen) ----------
  function showBackupFeedback(msg, ok = true) {
    const el = document.getElementById('backup-feedback');
    if (!el) return;
    el.textContent = msg;
    el.className = `feedback-box ${ok ? 'ok' : 'warn'}`;
    el.classList.remove('hidden');
  }

  document.getElementById('btn-copy-backup').addEventListener('click', async () => {
    try {
      const json = JSON.stringify(state);
      const code = 'CAMINO1:' + btoa(unescape(encodeURIComponent(json)));
      const input = document.getElementById('backup-code-input');
      input.value = code;
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(code);
        showBackupFeedback(`Copied your Progress Code (${state.sessions.length} sessions, ${Object.keys(state.ratings).length} rated cards)! Paste it on another device or browser anytime.`, true);
      } else {
        input.select();
        showBackupFeedback('Progress Code generated in the box above — tap to copy and save it.', true);
      }
    } catch (err) {
      showBackupFeedback('Could not generate backup code: ' + err.message, false);
    }
  });

  document.getElementById('btn-restore-backup').addEventListener('click', () => {
    const raw = (document.getElementById('backup-code-input').value || '').trim();
    if (!raw) {
      showBackupFeedback('Paste a Progress Code into the box first.', false);
      return;
    }
    try {
      const payload = raw.startsWith('CAMINO1:') ? raw.slice(8) : raw;
      const decoded = decodeURIComponent(escape(atob(payload)));
      const parsed = JSON.parse(decoded);
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.sessions)) {
        throw new Error('Invalid code format');
      }
      state = normalizeState(parsed, state);
      viewingDayOffset = 0;
      saveState();
      populateTimeZones();
      updateStats();
      renderCategoryChips();
      buildDeck();
      renderPlan();
      syncSessionsToServer();
      showBackupFeedback(`✓ Progress restored! Loaded ${state.sessions.length} completed sessions and ${Object.keys(state.ratings).length} card ratings.`, true);
    } catch {
      showBackupFeedback('That Progress Code looks incomplete or invalid. Copy the full code starting with CAMINO1: and try again.', false);
    }
  });

  document.getElementById('rp-help-toggle').addEventListener('click', () => {
    state.rpHelp = !state.rpHelp;
    saveState();
    renderScenario();
  });
  document.getElementById('sc-next').addEventListener('click', () => {
    scStep += 1;
    renderScenario();
  });
  document.getElementById('sc-restart').addEventListener('click', () => {
    scStep = 0;
    renderScenario();
  });

  // ---------- 6-Month Plan ----------
  function renderPlan() {
    const wrap = document.getElementById('plan-months');
    wrap.innerHTML = PLAN_MONTHS.map(m => `
      <div class="panel">
        <div class="section-head">
          <h3 class="section-title">${escapeHtml(m.month)}</h3>
          <span class="badge badge-accent">${escapeHtml(m.goal)}</span>
        </div>
        <div class="week-list">
          ${m.weeks.map(w => {
            const checked = !!state.completedWeeks[w.id];
            return `
              <label class="week-item">
                <input type="checkbox" data-week="${w.id}" ${checked ? 'checked' : ''} />
                <div>
                  <div class="week-title ${checked ? 'done' : ''}">${escapeHtml(w.title)}</div>
                  <div class="week-desc">${escapeHtml(w.desc)}</div>
                </div>
              </label>
            `;
          }).join('')}
        </div>
      </div>
    `).join('');
    wrap.querySelectorAll('[data-week]').forEach(cb => {
      cb.addEventListener('change', () => {
        state.completedWeeks[cb.dataset.week] = cb.checked;
        saveState();
        updateStats();
        renderPlan();
      });
    });
  }

  // ---------- Sound Guide ----------
  function renderSounds() {
    document.getElementById('vowel-grid').innerHTML = VOWELS.map(item => `
      <div class="vowel-card">
        <div style="display:flex; justify-content:space-between; align-items:center;">
          <span class="vowel-letter">${item.v}</span>
          <button type="button" data-say="${escapeHtml(item.ex)}" class="btn btn-soft btn-sm">🔊</button>
        </div>
        <div style="font-size:0.8rem; font-weight:600;">${escapeHtml(item.sound)}</div>
        <div style="font-size:0.77rem; color:var(--ink-muted);"><em>${escapeHtml(item.ex)}</em> (${escapeHtml(item.phon)})</div>
      </div>
    `).join('');

    document.getElementById('consonant-list').innerHTML = CONSONANTS.map(item => `
      <div class="phrase-row">
        <div class="phrase-main">
          <div class="phrase-es">${escapeHtml(item.rule)}</div>
          <div class="phrase-en">${escapeHtml(item.desc)}</div>
          <div class="phrase-phon">Examples: ${escapeHtml(item.ex)}</div>
        </div>
        <button type="button" data-say="${escapeHtml(item.ex.replace(/\s*\(.*?\)/g, ''))}" class="btn btn-soft btn-sm">🔊</button>
      </div>
    `).join('');

    document.getElementById('tab-sounds').querySelectorAll('[data-say]').forEach(btn => {
      btn.addEventListener('click', () => speak(btn.dataset.say, 'es-ES', 0.85));
    });
  }

  // ---------- Init ----------
  populateTimeZones();
  updateStats();
  renderTimer();
  renderCategoryChips();
  buildDeck();
  renderScenarioChips();
  renderScenario();
  renderPlan();
  renderSounds();
  initPushAndSW();
  checkLocal1800Reminder();
  setInterval(() => {
    checkMidnightRollover();
    checkLocal1800Reminder();
  }, 15000);
})();
