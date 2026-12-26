# Camino Francés Spanish Web App

An installable Progressive Web App (PWA) for learning Castilian Spanish from scratch in **15 minutes a day** for the Camino Francés, with **123 native Spain Spanish & French MP3 clips** and **daily 18:00 reminders through July 1, 2027**.

## Quick Deploy to Get Your Permanent iPhone `https://` Link

### Option A: Render (Free, No Credit Card Required)
1. Go to [render.com](https://render.com) → sign in with GitHub → **New + → Blueprint** (or **Web Service**) and pick this repository (`camino-frances-spanish`).
2. Render automatically reads `render.yaml` (`npm install --omit=dev` → `node server.js`) and gives you a permanent `https://camino-frances-spanish.onrender.com` URL.
3. *(Recommended for Render Free Tier so it never sleeps through 18:00)*: Create a free job at [cron-job.org](https://cron-job.org) to ping `https://<your-render-url>/api/cron-tick` every day at **18:00** (Hong Kong time). The server has a 10-minute wake-safe window and automatically skips sending if today is already completed.

### Option B: Railway or Fly.io (Always-On)
- Connect this repository on **Railway** (auto-detects `Dockerfile` / `package.json`) or run `fly launch` with the included `Dockerfile`.
- Optional environment variables for persistent push keys across redeploys:
  - `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY` (`npx web-push generate-vapid-keys`)
  - `VAPID_SUBJECT` (e.g. `mailto:you@example.com`)
  - `DATA_DIR` (mount a volume path such as `/app/data`)

## Setup on iPhone (for 18:00 Daily Push Reminders)
1. Open your deployed `https://...` URL in **iPhone Safari**.
2. Tap **Share (square with arrow) → Add to Home Screen → Add**.
3. Open the new **Camino Spanish** icon from your Home Screen.
4. Go to **Reminders (18:00)** → tap **Enable Daily 18:00 Push** → allow notifications → tap **Send Test Reminder Now**.
5. *(Optional offline backup)*: Also tap **Download 18:00 Daily .ics** to add a native Apple Calendar alarm through **July 1, 2027**.

## Local Development
```bash
npm install
npm start
# Runs on http://localhost:3456
```
