# ⚡ TradeSignalBot v2 — Setup Guide

A+ scalp signals only · GOLD + BTC/USD · M5+M15 · Auto-scanner + Chart analysis

---

## What this bot does

### 🔄 Auto Mode (no photos needed)
- Scans **GOLD** and **BTC/USD** every **5 minutes** automatically
- Fetches live candle data from Binance (free, no account needed)
- Runs **8-factor A+ checklist** on M5 + M15 timeframes
- Sends you a signal ONLY when 6/8+ factors align
- Prevents contradicting signals (no BUY then instant SELL at same price)
- 20-minute cooldown per symbol per direction

### 📸 Chart Photo Mode
- Send any chart screenshot → instant A+ analysis
- Works on any instrument, any timeframe
- Returns the same strict A+ criteria

### The 8 A+ Factors checked every scan:
1. M15 EMA stack (9 > 21 > 50 for bull, reverse for bear)
2. M5 EMA stack aligned with M15 trend
3. Price pulled back to EMA21 on M5 (clean entry zone)
4. MACD histogram expanding in trade direction
5. RSI in favorable zone (not overbought/oversold against trade)
6. ATR adequate for scalp volatility
7. Bollinger Band position confirms direction
8. Near key support (buy) or resistance (sell)

---

## STEP 1 — Get Telegram Bot Token

1. Open Telegram → search **@BotFather**
2. Send `/newbot`
3. Name it (e.g. "My Scalp Signals")
4. Username ending in `bot` (e.g. `myscalpsignal_bot`)
5. Copy the token: `7123456789:AAFxxxxxxxxxxxxxxx`

---

## STEP 2 — Get Anthropic API Key

1. Go to **https://console.anthropic.com**
2. Sign in → **API Keys** → **Create Key**
3. Copy it (starts with `sk-ant-...`)

---

## STEP 3 — Run the bot

**Requires Node.js 18+** → https://nodejs.org

```bash
# Unzip and enter the folder
cd trade-signal-bot-v2

# Install
npm install

# Create your .env file
cp .env.example .env

# Edit .env — paste your two keys
# TELEGRAM_TOKEN=...
# ANTHROPIC_API_KEY=...

# Start
npm start
```

You'll see:
```
⚡ TradeSignalBot v2 running — A+ scalps only · GOLD + BTC · M5+M15
[SCAN] 2025-... — scanning XAUUSD + BTCUSD
```

Now message your bot `/start` on Telegram — you're live!

---

## STEP 4 — Run 24/7 Free (Railway.app — recommended)

1. Go to **https://railway.app** → sign up free
2. New Project → **Deploy from GitHub** (upload files to a GitHub repo first)
   - OR: New Project → Empty → drag & drop files
3. Set environment variables in Railway dashboard:
   - `TELEGRAM_TOKEN`
   - `ANTHROPIC_API_KEY`
   - `BROADCAST_CHAT_ID` (optional)
4. Deploy → runs forever, no laptop needed

Alternative: **Render.com** (also free)
- New Web Service → connect repo
- Build: `npm install` | Start: `node bot.js`
- Add env vars → deploy

---

## STEP 5 — (Optional) Broadcast to Group/Channel

1. Create a Telegram group or channel
2. Add your bot as **Admin**
3. Get the chat ID:
   - For groups: add @userinfobot → it shows the ID
   - For channels: forward a channel message to @userinfobot
4. Add to .env: `BROADCAST_CHAT_ID=-1001234567890`

---

## Bot Commands

| Command | What it does |
|---|---|
| `/start` | Subscribe to auto-signals |
| `/stop` | Unsubscribe |
| `/status` | Scanner uptime + last directions |
| `/lastsignal` | Repeat last signal sent |
| Send photo | Analyze chart for A+ scalp |

---

## Signal Format

```
🟢 A+ SCALP SIGNAL — GOLD (XAU/USD)
⬆️ BUY | M5+M15 Confirmed | Score: 7/8

📌 Strategy: EMA21 Pullback
⏱ Timeframe: M5 entry · M15 trend

━━━━━━━━━━━━━━━━━━━━
💲 Entry:       2345.50
🛑 Stop Loss:   2343.20
✅ Take Profit: 2349.64
⚖️ R:R Ratio:  1:2.2
━━━━━━━━━━━━━━━━━━━━

📊 RSI M5: 52.3  |  RSI M15: 58.1
   EMA9: 2345.1  |  EMA21: 2344.8

🔗 Confluence (7 factors):
  ✦ M15 EMA stack bullish (9>21>50)
  ✦ M5 EMA stack bullish
  ✦ Price at M5 EMA21 pullback
  ✦ MACD histogram expanding bullish
  ✦ RSI favorable for buy
  ✦ ATR adequate (2.18)
  ✦ Price above BB mid, room to upper
```

---

## Notes

- Data comes from **Binance public API** — no account needed
- Gold uses `XAUUSDT` pair on Binance
- BTC uses `BTCUSDT` pair on Binance
- Scanner runs every 5 min but only SENDS when A+ conditions met
- 20-minute cooldown prevents spam of same signal
- Direction flip requires score 7+ (protects against chop)

---

*⚠️ For educational purposes only. Not financial advice. Always use proper risk management.*
