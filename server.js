const express = require('express');
const cron = require('node-cron');
const webpush = require('web-push');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3456;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const STORE_PATH = path.join(DATA_DIR, 'store.json');
const DEFAULT_REMINDER_TIME = '18:00';
const DEFAULT_END_DATE = '2027-07-01';
const DEFAULT_TIMEZONE = 'Asia/Hong_Kong';

fs.mkdirSync(DATA_DIR, { recursive: true });

// ---------- Persistent JSON Store ----------
function loadStore() {
  try {
    if (fs.existsSync(STORE_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'));
      return {
        vapid: parsed.vapid || null,
        subscriptions: parsed.subscriptions || {},
        history: Array.isArray(parsed.history) ? parsed.history.slice(-100) : []
      };
    }
  } catch (err) {
    console.error('[store] Failed to read store.json, starting fresh:', err.message);
  }
  return { vapid: null, subscriptions: {}, history: [] };
}

function saveStore() {
  const tmp = `${STORE_PATH}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8');
  fs.renameSync(tmp, STORE_PATH);
}

const store = loadStore();

// Configure VAPID keys (env vars take priority for cloud deployments)
let vapidPublicKey = process.env.VAPID_PUBLIC_KEY || (store.vapid && store.vapid.publicKey);
let vapidPrivateKey = process.env.VAPID_PRIVATE_KEY || (store.vapid && store.vapid.privateKey);
const vapidSubject = process.env.VAPID_SUBJECT || 'mailto:camino-trainer@example.com';

if (!vapidPublicKey || !vapidPrivateKey) {
  const keys = webpush.generateVAPIDKeys();
  vapidPublicKey = keys.publicKey;
  vapidPrivateKey = keys.privateKey;
  store.vapid = { publicKey: vapidPublicKey, privateKey: vapidPrivateKey };
  saveStore();
  console.log('[vapid] Generated and saved new VAPID keys to', STORE_PATH);
}

webpush.setVapidDetails(vapidSubject, vapidPublicKey, vapidPrivateKey);

// ---------- Date & Timezone Helpers ----------
function isValidTime(str) {
  return typeof str === 'string' && /^([01]\d|2[0-3]):([0-5]\d)$/.test(str);
}

function isValidDate(str) {
  return typeof str === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(str);
}

function isValidTimeZone(tz) {
  if (typeof tz !== 'string' || !tz.trim()) return false;
  try {
    Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

function getLocalParts(date, timeZone) {
  const safeTz = isValidTimeZone(timeZone) ? timeZone : DEFAULT_TIMEZONE;
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: safeTz,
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
  const hour = parts.hour === '24' ? '00' : parts.hour;
  return {
    localDate: `${parts.year}-${parts.month}-${parts.day}`,
    localTime: `${hour}:${parts.minute}`,
    timeZone: safeTz
  };
}

function daysBetween(isoStart, isoEnd) {
  const a = new Date(`${isoStart}T00:00:00Z`);
  const b = new Date(`${isoEnd}T00:00:00Z`);
  return Math.max(0, Math.round((b - a) / 86400000));
}

// ---------- Push Notification Sender ----------
async function sendPushToRecord(clientId, record, payload) {
  if (!record || !record.subscription) {
    throw new Error('No push subscription saved for this browser');
  }
  try {
    await webpush.sendNotification(record.subscription, JSON.stringify(payload), {
      TTL: 3600,
      urgency: 'high'
    });
    return { ok: true };
  } catch (err) {
    if (err.statusCode === 404 || err.statusCode === 410) {
      delete store.subscriptions[clientId];
      saveStore();
      console.log(`[push] Removed expired subscription for ${clientId}`);
    }
    throw err;
  }
}

function timeToMinutes(hhmm) {
  const [h, m] = String(hhmm || '18:00').split(':').map(Number);
  return h * 60 + m;
}

async function runReminderSweep(now = new Date()) {
  const entries = Object.entries(store.subscriptions);
  if (entries.length === 0) return { checked: 0, sent: 0 };

  let sent = 0;
  let dirty = false;

  for (const [clientId, rec] of entries) {
    if (rec.paused || !rec.subscription) continue;

    const tz = rec.timezone || DEFAULT_TIMEZONE;
    const reminderTime = rec.reminderTime || DEFAULT_REMINDER_TIME;
    const endDate = rec.endDate || DEFAULT_END_DATE;
    const { localDate, localTime } = getLocalParts(now, tz);

    // Automatically stop after July 1, 2027 (inclusive)
    if (localDate > endDate) continue;
    // Fire at reminderTime (with a 10-minute wake-safe grace window for sleeping free-tier hosts)
    const diffMins = timeToMinutes(localTime) - timeToMinutes(reminderTime);
    if (diffMins < 0 || diffMins > 10) continue;
    // Prevent duplicate notification on the same day
    if (rec.lastRemindedDate === localDate) continue;
    // Skip if today's 15-min task is already completed
    if (Array.isArray(rec.completedDates) && rec.completedDates.includes(localDate)) continue;

    const daysLeft = daysBetween(localDate, endDate);
    const payload = {
      title: '¡Buen Camino! 15-min Spanish time',
      body: daysLeft > 0
        ? `${daysLeft} days until July 1, 2027. Tap to finish today's 15-minute session.`
        : 'July 1, 2027 is here — ¡Buen Camino! Tap for your final quick review.',
      tag: `camino-daily-${localDate}`,
      url: '/?from=reminder#today',
      localDate,
      reminderTime
    };

    try {
      await sendPushToRecord(clientId, rec, payload);
      rec.lastRemindedDate = localDate;
      rec.lastSentAt = now.toISOString();
      store.history.push({ clientId, localDate, localTime, tz, sentAt: now.toISOString() });
      if (store.history.length > 100) store.history = store.history.slice(-100);
      sent += 1;
      dirty = true;
      console.log(`[reminder] Sent daily ${reminderTime} push to ${clientId} (${localDate} ${tz})`);
    } catch (err) {
      console.error(`[reminder] Push failed for ${clientId}:`, err.statusCode || err.message);
    }
  }

  if (dirty) saveStore();
  return { checked: entries.length, sent };
}

// Check every minute on the minute, and once right after boot (catches wake-ups right at 18:00)
cron.schedule('* * * * *', () => {
  runReminderSweep().catch(err => console.error('[cron] Sweep error:', err));
});
setTimeout(() => {
  runReminderSweep().catch(err => console.error('[boot] Sweep error:', err));
}, 3000);

// ---------- Express App ----------
const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '256kb' }));

// Static assets: cache MP3 clips aggressively, keep HTML/SW fresh
app.use('/audio', express.static(path.join(__dirname, 'public', 'audio'), {
  maxAge: '30d',
  immutable: true
}));
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders(res, filePath) {
    if (filePath.endsWith('sw.js') || filePath.endsWith('index.html')) {
      res.setHeader('Cache-Control', 'no-cache');
    }
  }
}));

// Health check (also supports ?sweep=1 for external cron pingers)
app.get('/api/health', async (req, res) => {
  let sweep = null;
  if (req.query.sweep === '1') {
    sweep = await runReminderSweep();
  }
  res.json({
    ok: true,
    subscribers: Object.keys(store.subscriptions).length,
    defaultReminderTime: DEFAULT_REMINDER_TIME,
    defaultEndDate: DEFAULT_END_DATE,
    serverTimeUtc: new Date().toISOString(),
    ...(sweep ? { sweep } : {})
  });
});

// Lightweight endpoint for free external cron services (e.g. cron-job.org at 18:00 HKT)
app.get('/api/cron-tick', async (_req, res) => {
  const result = await runReminderSweep();
  res.json({ ok: true, ...result, serverTimeUtc: new Date().toISOString() });
});

// Client configuration
app.get('/api/config', (_req, res) => {
  res.json({
    vapidPublicKey,
    defaultReminderTime: DEFAULT_REMINDER_TIME,
    defaultEndDate: DEFAULT_END_DATE,
    defaultTimeZone: DEFAULT_TIMEZONE
  });
});

// Check saved reminder settings for a clientId
app.get('/api/reminder-status', (req, res) => {
  const clientId = String(req.query.clientId || '').trim();
  const rec = clientId ? store.subscriptions[clientId] : null;
  if (!rec) {
    return res.json({
      subscribed: false,
      reminderTime: DEFAULT_REMINDER_TIME,
      timezone: DEFAULT_TIMEZONE,
      endDate: DEFAULT_END_DATE,
      paused: false,
      lastRemindedDate: null
    });
  }
  res.json({
    subscribed: !!rec.subscription,
    reminderTime: rec.reminderTime || DEFAULT_REMINDER_TIME,
    timezone: rec.timezone || DEFAULT_TIMEZONE,
    endDate: rec.endDate || DEFAULT_END_DATE,
    paused: !!rec.paused,
    lastRemindedDate: rec.lastRemindedDate || null,
    completedCount: Array.isArray(rec.completedDates) ? rec.completedDates.length : 0
  });
});

// Subscribe or update daily 18:00 reminder schedule
app.post('/api/subscribe', (req, res) => {
  const body = req.body || {};
  const clientId = String(body.clientId || '').trim() || crypto.randomUUID();
  const reminderTime = isValidTime(body.reminderTime) ? body.reminderTime : DEFAULT_REMINDER_TIME;
  const timezone = isValidTimeZone(body.timezone) ? body.timezone : DEFAULT_TIMEZONE;
  const endDate = isValidDate(body.endDate) ? body.endDate : DEFAULT_END_DATE;
  const existing = store.subscriptions[clientId] || {};

  const subscription = body.subscription || existing.subscription || null;
  if (!subscription || !subscription.endpoint) {
    return res.status(400).json({ ok: false, error: 'Valid PushSubscription object is required.' });
  }

  const completedDates = Array.isArray(body.completedDates)
    ? body.completedDates.filter(isValidDate)
    : (existing.completedDates || []);

  store.subscriptions[clientId] = {
    clientId,
    subscription,
    reminderTime,
    timezone,
    endDate,
    paused: !!body.paused,
    completedDates,
    lastRemindedDate: existing.lastRemindedDate || null,
    updatedAt: new Date().toISOString()
  };
  saveStore();

  res.json({
    ok: true,
    clientId,
    reminderTime,
    timezone,
    endDate,
    paused: !!body.paused
  });
});

// Unsubscribe from push reminders
app.post('/api/unsubscribe', (req, res) => {
  const { clientId, endpoint } = req.body || {};
  let removed = false;
  if (clientId && store.subscriptions[clientId]) {
    delete store.subscriptions[clientId];
    removed = true;
  } else if (endpoint) {
    for (const [id, rec] of Object.entries(store.subscriptions)) {
      if (rec.subscription && rec.subscription.endpoint === endpoint) {
        delete store.subscriptions[id];
        removed = true;
      }
    }
  }
  if (removed) saveStore();
  res.json({ ok: true, removed });
});

// Sync completed daily sessions so 18:00 push is automatically skipped when already done
app.post('/api/session', (req, res) => {
  const { clientId, completedDates } = req.body || {};
  if (!clientId || !store.subscriptions[clientId]) {
    return res.json({ ok: true, synced: false });
  }
  if (Array.isArray(completedDates)) {
    store.subscriptions[clientId].completedDates = completedDates.filter(isValidDate);
    store.subscriptions[clientId].updatedAt = new Date().toISOString();
    saveStore();
  }
  res.json({ ok: true, synced: true });
});

// Send an immediate test push notification
app.post('/api/test-reminder', async (req, res) => {
  const { clientId } = req.body || {};
  const rec = clientId ? store.subscriptions[clientId] : null;
  if (!rec || !rec.subscription) {
    return res.status(404).json({ ok: false, error: 'Enable Push Reminders first so this device is registered.' });
  }
  const { localDate } = getLocalParts(new Date(), rec.timezone || DEFAULT_TIMEZONE);
  const daysLeft = daysBetween(localDate, rec.endDate || DEFAULT_END_DATE);
  try {
    await sendPushToRecord(clientId, rec, {
      title: '¡Buen Camino! Test Reminder Works',
      body: `Daily ${rec.reminderTime || DEFAULT_REMINDER_TIME} reminders are active until ${rec.endDate || DEFAULT_END_DATE} (${daysLeft} days left).`,
      tag: 'camino-test-reminder',
      url: '/?from=test#today'
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message || 'Push delivery failed' });
  }
});

// Dynamic RFC 5545 Daily 18:00 Calendar File (.ics) until July 1, 2027
app.get('/api/reminder.ics', (req, res) => {
  const reminderTime = isValidTime(req.query.time) ? req.query.time : DEFAULT_REMINDER_TIME;
  const tz = isValidTimeZone(req.query.tz) ? req.query.tz : DEFAULT_TIMEZONE;
  const endDate = isValidDate(req.query.end) ? req.query.end : DEFAULT_END_DATE;
  const appUrl = typeof req.query.url === 'string' && /^https?:\/\//i.test(req.query.url)
    ? req.query.url
    : `${req.protocol}://${req.get('host')}/`;

  const [hh, mm] = reminderTime.split(':').map(Number);
  const endMinTotal = hh * 60 + mm + 15;
  const endHH = String(Math.floor(endMinTotal / 60) % 24).padStart(2, '0');
  const endMM = String(endMinTotal % 60).padStart(2, '0');

  const now = new Date();
  const { localDate } = getLocalParts(now, tz);
  const startCompact = localDate.replace(/-/g, '');
  const dtStart = `${startCompact}T${String(hh).padStart(2, '0')}${String(mm).padStart(2, '0')}00`;
  const dtEnd = `${startCompact}T${endHH}${endMM}00`;
  // RFC 5545: UNTIL in UTC covers July 1, 2027 across all timezones (23:59:59Z)
  const untilUtc = `${endDate.replace(/-/g, '')}T235959Z`;
  const stampUtc = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');

  const icsLines = [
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
  ];

  res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="camino-spanish-1800-daily-until-2027-07-01.ics"');
  res.send(icsLines.join('\r\n') + '\r\n');
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`[camino-app] Running at http://localhost:${PORT} (daily 18:00 reminder scheduler active through ${DEFAULT_END_DATE})`);
});
