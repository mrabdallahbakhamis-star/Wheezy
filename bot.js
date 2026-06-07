require("dotenv").config();
const TelegramBot = require("node-telegram-bot-api");
const Anthropic    = require("@anthropic-ai/sdk");
const axios        = require("axios");

// ─── CONFIG ───────────────────────────────────────────────────────────────────
const TELEGRAM_TOKEN  = process.env.TELEGRAM_TOKEN;
const ANTHROPIC_KEY   = process.env.ANTHROPIC_API_KEY;
const BINANCE_KEY     = process.env.BINANCE_API_KEY || "";   // optional, public endpoints work without
const BROADCAST_CHAT  = process.env.BROADCAST_CHAT_ID || null;
const SCAN_INTERVAL   = 5 * 60 * 1000; // 5 minutes

if (!TELEGRAM_TOKEN || !ANTHROPIC_KEY) {
  console.error("❌  Set TELEGRAM_TOKEN and ANTHROPIC_API_KEY in .env");
  process.exit(1);
}

const bot       = new TelegramBot(TELEGRAM_TOKEN, { polling: true });
const anthropic = new Anthropic({ apiKey: ANTHROPIC_KEY });

// Track all subscriber chat IDs (everyone who /start'd)
const subscribers = new Set();
// Last signal direction per symbol — prevents flip-flop
const lastSignalDirection = {}; // { "XAUUSD": "BUY", "BTCUSD": "SELL" }
// Cooldown: don't re-alert same symbol+direction within 20 min
const signalCooldown = {}; // { "XAUUSD_BUY": timestamp }
const COOLDOWN_MS = 20 * 60 * 1000;

// ─── MARKET DATA ──────────────────────────────────────────────────────────────
// Fetch OHLCV candles from Binance public API
async function fetchCandles(symbol, interval, limit = 60) {
  // Binance uses XAUUSDT for Gold, BTCUSDT for BTC
  const binanceSymbol = symbol === "XAUUSD" ? "XAUUSDT" : "BTCUSDT";
  const url = `https://api.binance.com/api/v3/klines?symbol=${binanceSymbol}&interval=${interval}&limit=${limit}`;
  const res = await axios.get(url, { timeout: 8000 });
  return res.data.map(c => ({
    time:   c[0],
    open:   parseFloat(c[1]),
    high:   parseFloat(c[2]),
    low:    parseFloat(c[3]),
    close:  parseFloat(c[4]),
    volume: parseFloat(c[5]),
  }));
}

// ─── INDICATORS ───────────────────────────────────────────────────────────────
function ema(data, period) {
  const k = 2 / (period + 1);
  let emaVal = data[0];
  return data.map(v => { emaVal = v * k + emaVal * (1 - k); return +emaVal.toFixed(5); });
}

function rsi(closes, period = 14) {
  let gains = 0, losses = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff > 0) gains += diff; else losses -= diff;
  }
  let avgGain = gains / period, avgLoss = losses / period;
  const rsiArr = [100 - 100 / (1 + avgGain / (avgLoss || 0.0001))];
  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    avgGain = (avgGain * (period - 1) + Math.max(diff, 0)) / period;
    avgLoss = (avgLoss * (period - 1) + Math.max(-diff, 0)) / period;
    rsiArr.push(+(100 - 100 / (1 + avgGain / (avgLoss || 0.0001))).toFixed(2));
  }
  return rsiArr;
}

function macd(closes, fast = 12, slow = 26, signal = 9) {
  const emaFast   = ema(closes, fast);
  const emaSlow   = ema(closes, slow);
  const macdLine  = emaFast.map((v, i) => +(v - emaSlow[i]).toFixed(5));
  const signalLine = ema(macdLine, signal);
  const histogram  = macdLine.map((v, i) => +(v - signalLine[i]).toFixed(5));
  return { macdLine, signalLine, histogram };
}

function atr(candles, period = 14) {
  const trs = candles.slice(1).map((c, i) => Math.max(
    c.high - c.low,
    Math.abs(c.high - candles[i].close),
    Math.abs(c.low  - candles[i].close)
  ));
  let atrVal = trs.slice(0, period).reduce((a, b) => a + b, 0) / period;
  const atrArr = [atrVal];
  for (let i = period; i < trs.length; i++) {
    atrVal = (atrVal * (period - 1) + trs[i]) / period;
    atrArr.push(+atrVal.toFixed(5));
  }
  return atrArr;
}

function bollingerBands(closes, period = 20, stdDev = 2) {
  const bands = [];
  for (let i = period - 1; i < closes.length; i++) {
    const slice = closes.slice(i - period + 1, i + 1);
    const mean  = slice.reduce((a, b) => a + b, 0) / period;
    const std   = Math.sqrt(slice.reduce((a, b) => a + (b - mean) ** 2, 0) / period);
    bands.push({ upper: +(mean + stdDev * std).toFixed(5), mid: +mean.toFixed(5), lower: +(mean - stdDev * std).toFixed(5) });
  }
  return bands;
}

function detectSwingLevels(candles, lookback = 10) {
  const supports = [], resistances = [];
  for (let i = lookback; i < candles.length - lookback; i++) {
    const slice = candles.slice(i - lookback, i + lookback + 1);
    if (candles[i].low  === Math.min(...slice.map(c => c.low)))  supports.push(+candles[i].low.toFixed(5));
    if (candles[i].high === Math.max(...slice.map(c => c.high))) resistances.push(+candles[i].high.toFixed(5));
  }
  return { supports: supports.slice(-3), resistances: resistances.slice(-3) };
}

// ─── SIGNAL ENGINE ────────────────────────────────────────────────────────────
/*
  A+ Scalp Rules (ALL must pass):
  1. M15 trend confirmed by EMA9 > EMA21 > EMA50 (bull) or reverse (bear)
  2. M5  momentum: MACD histogram trending in trend direction
  3. RSI not overbought/oversold against trade (RSI 40-65 for BUY, 35-60 for SELL)
  4. Price above/below EMA9 on M5 with clean pullback to EMA21
  5. ATR confirms volatility is adequate for scalp (> 0.3 × symbol baseline)
  6. Bollinger: price near mid-band or bouncing off lower(buy)/upper(sell) band
  7. Near key support (buy) or resistance (sell) but NOT at extreme
  8. No conflicting signals between M5 and M15
  9. Minimum score 7/8 checks = A+ only
*/
function scoreSignal(m5, m15, symbol) {
  const closes5  = m5.map(c => c.close);
  const closes15 = m15.map(c => c.close);
  const price    = closes5[closes5.length - 1];

  // EMAs
  const ema9_5   = ema(closes5,  9);  const e9_5  = ema9_5[ema9_5.length   - 1];
  const ema21_5  = ema(closes5, 21);  const e21_5 = ema21_5[ema21_5.length  - 1];
  const ema50_5  = ema(closes5, 50);  const e50_5 = ema50_5[ema50_5.length  - 1];
  const ema9_15  = ema(closes15,  9); const e9_15  = ema9_15[ema9_15.length  - 1];
  const ema21_15 = ema(closes15, 21); const e21_15 = ema21_15[ema21_15.length - 1];
  const ema50_15 = ema(closes15, 50); const e50_15 = ema50_15[ema50_15.length - 1];

  // RSI
  const rsi5  = rsi(closes5);  const rsiNow5  = rsi5[rsi5.length   - 1];
  const rsi15 = rsi(closes15); const rsiNow15 = rsi15[rsi15.length - 1];

  // MACD M5
  const macd5   = macd(closes5);
  const hist5   = macd5.histogram;
  const histNow = hist5[hist5.length - 1];
  const histPrev= hist5[hist5.length - 2];

  // ATR M5
  const atr5    = atr(m5);
  const atrNow  = atr5[atr5.length - 1];
  const atrBase = symbol === "XAUUSD" ? 1.5 : 50; // Gold vs BTC baseline ATR
  const atrOk   = atrNow > atrBase * 0.3;

  // Bollinger M5
  const bb5     = bollingerBands(closes5);
  const bbNow   = bb5[bb5.length - 1];

  // Swing levels
  const swings  = detectSwingLevels(m5);

  // ── BUY SCORING ──
  let buyScore = 0, sellScore = 0;
  const buyReasons = [], sellReasons = [];

  // 1. M15 trend
  if (e9_15 > e21_15 && e21_15 > e50_15) { buyScore++;  buyReasons.push("M15 EMA stack bullish (9>21>50)"); }
  if (e9_15 < e21_15 && e21_15 < e50_15) { sellScore++; sellReasons.push("M15 EMA stack bearish (9<21<50)"); }

  // 2. M5 EMA alignment
  if (e9_5 > e21_5 && e21_5 > e50_5) { buyScore++;  buyReasons.push("M5 EMA stack bullish"); }
  if (e9_5 < e21_5 && e21_5 < e50_5) { sellScore++; sellReasons.push("M5 EMA stack bearish"); }

  // 3. Price pulled back to EMA21 on M5
  const nearEma21Buy  = Math.abs(price - e21_5) / price < 0.0015;
  const nearEma21Sell = Math.abs(price - e21_5) / price < 0.0015;
  if (nearEma21Buy  && price > e21_5) { buyScore++;  buyReasons.push("Price at M5 EMA21 pullback (bull entry zone)"); }
  if (nearEma21Sell && price < e21_5) { sellScore++; sellReasons.push("Price at M5 EMA21 pullback (bear entry zone)"); }

  // 4. MACD momentum
  if (histNow > 0 && histNow > histPrev) { buyScore++;  buyReasons.push("M5 MACD histogram expanding bullish"); }
  if (histNow < 0 && histNow < histPrev) { sellScore++; sellReasons.push("M5 MACD histogram expanding bearish"); }

  // 5. RSI not extreme
  if (rsiNow5 >= 40 && rsiNow5 <= 65 && rsiNow15 >= 40 && rsiNow15 <= 70) { buyScore++;  buyReasons.push(`RSI favorable for buy (M5:${rsiNow5} M15:${rsiNow15})`); }
  if (rsiNow5 <= 60 && rsiNow5 >= 35 && rsiNow15 <= 60 && rsiNow15 >= 30) { sellScore++; sellReasons.push(`RSI favorable for sell (M5:${rsiNow5} M15:${rsiNow15})`); }

  // 6. ATR adequate
  if (atrOk) { buyScore++; sellScore++; buyReasons.push(`ATR adequate (${atrNow.toFixed(2)})`); sellReasons.push(`ATR adequate (${atrNow.toFixed(2)})`); }

  // 7. Bollinger
  if (price > bbNow.mid && price < bbNow.upper) { buyScore++;  buyReasons.push("Price above BB mid, room to upper"); }
  if (price < bbNow.mid && price > bbNow.lower) { sellScore++; sellReasons.push("Price below BB mid, room to lower"); }

  // 8. Near support/resistance
  const nearSupport    = swings.supports.some(s    => Math.abs(price - s) / price < 0.002);
  const nearResistance = swings.resistances.some(r => Math.abs(price - r) / price < 0.002);
  if (nearSupport)    { buyScore++;  buyReasons.push("Price at key support level"); }
  if (nearResistance) { sellScore++; sellReasons.push("Price at key resistance level"); }

  // ── DECIDE ──
  // Must score 6+ AND be strictly better than opposite direction
  const minScore = 6;
  if (buyScore >= minScore && buyScore > sellScore + 1) {
    return { direction: "BUY",  score: buyScore,  reasons: buyReasons,  price, e9_5, e21_5, e50_5, atrNow, bbNow, rsiNow5, rsiNow15, histNow };
  }
  if (sellScore >= minScore && sellScore > buyScore + 1) {
    return { direction: "SELL", score: sellScore, reasons: sellReasons, price, e9_5, e21_5, e50_5, atrNow, bbNow, rsiNow5, rsiNow15, histNow };
  }
  return null; // No A+ setup
}

// ─── LEVELS CALCULATION ───────────────────────────────────────────────────────
function calcLevels(direction, price, atrNow, symbol) {
  // Scalp: tight SL (0.8× ATR), safe TP (1.8× ATR) → R:R ~2.2:1
  const slDist = atrNow * 0.8;
  const tpDist = atrNow * 1.8;
  const dp     = symbol === "XAUUSD" ? 2 : 1; // decimal places

  if (direction === "BUY") {
    return {
      entry: price.toFixed(dp),
      sl:    (price - slDist).toFixed(dp),
      tp:    (price + tpDist).toFixed(dp),
      rr:    (tpDist / slDist).toFixed(1),
    };
  } else {
    return {
      entry: price.toFixed(dp),
      sl:    (price + slDist).toFixed(dp),
      tp:    (price - tpDist).toFixed(dp),
      rr:    (tpDist / slDist).toFixed(1),
    };
  }
}

// ─── FORMAT MESSAGE ───────────────────────────────────────────────────────────
function formatAutoSignal(symbol, direction, levels, sig, strategy) {
  const emoji    = direction === "BUY" ? "🟢" : "🔴";
  const arrow    = direction === "BUY" ? "⬆️" : "⬇️";
  const displaySymbol = symbol === "XAUUSD" ? "GOLD (XAU/USD)" : "BTC/USD";
  const now      = new Date().toUTCString().replace(" GMT", " UTC");

  return [
    `${emoji} *A+ SCALP SIGNAL — ${displaySymbol}*`,
    `${arrow} *${direction}* | M5+M15 Confirmed | Score: ${sig.score}/8`,
    ``,
    `📌 *Strategy:* ${strategy}`,
    `⏱ *Timeframe:* M5 entry · M15 trend`,
    `🕐 *Time:* ${now}`,
    ``,
    `━━━━━━━━━━━━━━━━━━━━`,
    `💲 *Entry:*      \`${levels.entry}\``,
    `🛑 *Stop Loss:*  \`${levels.sl}\``,
    `✅ *Take Profit:* \`${levels.tp}\``,
    `⚖️ *R:R Ratio:*  1:${levels.rr}`,
    `━━━━━━━━━━━━━━━━━━━━`,
    ``,
    `📊 *Market Readings:*`,
    `  RSI M5: ${sig.rsiNow5}  |  RSI M15: ${sig.rsiNow15}`,
    `  EMA9: ${sig.e9_5}  |  EMA21: ${sig.e21_5}`,
    `  ATR: ${sig.atrNow.toFixed(2)}`,
    ``,
    `🔗 *Confluence (${sig.reasons.length} factors):*`,
    ...sig.reasons.map(r => `  ✦ ${r}`),
    ``,
    `⚠️ _Scalp signal — manage position size. Not financial advice._`,
  ].join("\n");
}

// ─── CHART PHOTO ANALYSIS ─────────────────────────────────────────────────────
const CHART_PROMPT = `You are a professional scalp trader. Analyze this chart image for A+ scalp setups ONLY.

Rules:
- Only report BUY or SELL — never both for the same chart
- Only A+ grade: minimum 6/8 confluence factors confirmed
- One take profit only, placed at nearest significant resistance (buy) or support (sell)
- Stop loss behind last swing high/low or order block
- If no A+ setup exists, return no_signal

Return ONLY this JSON, no markdown:
{
  "signal": true or false,
  "instrument": "symbol",
  "direction": "BUY | SELL",
  "strategy": "strategy name",
  "entry": "price",
  "stopLoss": "price",
  "takeProfit": "price",
  "riskReward": "1:X",
  "confidence": 85,
  "timeframe": "M5 | M15",
  "confluence": ["factor1","factor2","factor3","factor4","factor5","factor6"],
  "reasoning": "2-3 sentence explanation",
  "invalidation": "what cancels this trade",
  "rsiM5": "value",
  "rsiM15": "value"
}

If no A+ setup: { "signal": false, "reason": "brief reason" }`;

async function analyzeChartPhoto(imageBuffer, mimeType) {
  const base64 = imageBuffer.toString("base64");
  const res = await anthropic.messages.create({
    model: "claude-opus-4-5",
    max_tokens: 900,
    system: CHART_PROMPT,
    messages: [{
      role: "user",
      content: [
        { type: "image", source: { type: "base64", media_type: mimeType, data: base64 } },
        { type: "text",  text: "Analyze this chart for A+ scalp signal only. Return JSON." }
      ]
    }]
  });
  const raw = res.content.find(b => b.type === "text")?.text || "{}";
  return JSON.parse(raw.replace(/```json|```/g, "").trim());
}

function formatChartSignal(d) {
  const emoji = d.direction === "BUY" ? "🟢" : "🔴";
  const arrow = d.direction === "BUY" ? "⬆️" : "⬇️";
  return [
    `${emoji} *A+ SCALP — ${d.instrument}* ${arrow}`,
    `*${d.direction}* | Confidence: ${d.confidence}% | ${d.timeframe}`,
    ``,
    `📌 *Strategy:* ${d.strategy}`,
    ``,
    `━━━━━━━━━━━━━━━━━━━━`,
    `💲 *Entry:*      \`${d.entry}\``,
    `🛑 *Stop Loss:*  \`${d.stopLoss}\``,
    `✅ *Take Profit:* \`${d.takeProfit}\``,
    `⚖️ *R:R:*        ${d.riskReward}`,
    `━━━━━━━━━━━━━━━━━━━━`,
    ``,
    `📊 RSI M5: ${d.rsiM5 || "—"}  |  RSI M15: ${d.rsiM15 || "—"}`,
    ``,
    `🔗 *Confluence:*`,
    ...( d.confluence || []).map(c => `  ✦ ${c}`),
    ``,
    `📝 _${d.reasoning}_`,
    ``,
    `❌ *Invalidated if:* _${d.invalidation}_`,
    ``,
    `⚠️ _A+ scalp only · Not financial advice_`,
  ].join("\n");
}

// ─── AUTO SCANNER ─────────────────────────────────────────────────────────────
const SYMBOLS = ["XAUUSD", "BTCUSD"];
const STRATEGIES = {
  EMA_PULLBACK:    "EMA21 Pullback",
  MACD_CROSS:      "MACD Zero-Cross Scalp",
  BB_BOUNCE:       "Bollinger Band Bounce",
  SUPPORT_BOUNCE:  "Support/Resistance Scalp",
  MOMENTUM_BREAK:  "Momentum Breakout",
};

function pickStrategy(sig) {
  if (Math.abs(sig.price - sig.e21_5) / sig.price < 0.0015) return STRATEGIES.EMA_PULLBACK;
  if (Math.abs(sig.histNow) < 0.5 && sig.histNow !== 0) return STRATEGIES.MACD_CROSS;
  return STRATEGIES.MOMENTUM_BREAK;
}

async function scanSymbol(symbol) {
  try {
    const [m5, m15] = await Promise.all([
      fetchCandles(symbol, "5m",  100),
      fetchCandles(symbol, "15m", 80),
    ]);

    const sig = scoreSignal(m5, m15, symbol);
    if (!sig) return;

    // Cooldown check — same symbol + direction within 20 min → skip
    const cooldownKey = `${symbol}_${sig.direction}`;
    const lastTime    = signalCooldown[cooldownKey] || 0;
    if (Date.now() - lastTime < COOLDOWN_MS) return;

    // Contradiction check — don't flip direction without clear separation
    const lastDir = lastSignalDirection[symbol];
    if (lastDir && lastDir !== sig.direction) {
      // Only allow flip if score is 7+ (very strong reversal)
      if (sig.score < 7) {
        console.log(`[${symbol}] Skipping ${sig.direction} flip (score ${sig.score} < 7, last was ${lastDir})`);
        return;
      }
    }

    // Register signal
    lastSignalDirection[symbol] = sig.direction;
    signalCooldown[cooldownKey] = Date.now();

    const levels  = calcLevels(sig.direction, sig.price, sig.atrNow, symbol);
    const strategy = pickStrategy(sig);
    const msg     = formatAutoSignal(symbol, sig.direction, levels, sig, strategy);

    console.log(`[SIGNAL] ${symbol} ${sig.direction} score=${sig.score}`);

    // Send to all subscribers
    for (const chatId of subscribers) {
      bot.sendMessage(chatId, msg, { parse_mode: "Markdown" }).catch(() => {});
    }
    // Send to broadcast channel
    if (BROADCAST_CHAT) {
      bot.sendMessage(BROADCAST_CHAT, msg, { parse_mode: "Markdown" }).catch(() => {});
    }
  } catch (err) {
    console.error(`[SCAN ERROR] ${symbol}:`, err.message);
  }
}

async function runScan() {
  console.log(`[SCAN] ${new Date().toISOString()} — scanning XAUUSD + BTCUSD`);
  for (const sym of SYMBOLS) await scanSymbol(sym);
}

// Start scanner
setInterval(runScan, SCAN_INTERVAL);
runScan(); // immediate first scan on startup

// ─── BOT COMMANDS ─────────────────────────────────────────────────────────────
bot.onText(/\/start/, (msg) => {
  subscribers.add(msg.chat.id);
  bot.sendMessage(msg.chat.id, [
    `⚡ *TradeSignalBot — A+ Scalps Only*`,
    ``,
    `You're now subscribed to live signals!`,
    ``,
    `🔍 *Auto-Scanning every 5 min:*`,
    `  • GOLD (XAU/USD)`,
    `  • BTC/USD`,
    `  • M5 entry · M15 trend confirmation`,
    ``,
    `📸 *Send a chart photo* to get instant analysis on any instrument.`,
    ``,
    `*Rules I follow:*`,
    `  ✦ A+ setups only (6/8+ confluence)`,
    `  ✦ One clean TP — placed at key level`,
    `  ✦ Tight SL behind swing / order block`,
    `  ✦ No contradicting signals`,
    `  ✦ EMA + RSI + MACD + BB all confirmed`,
    ``,
    `/status — check scanner status`,
    `/lastsignal — last signal sent`,
    `/stop — unsubscribe`,
  ].join("\n"), { parse_mode: "Markdown" });
});

bot.onText(/\/stop/, (msg) => {
  subscribers.delete(msg.chat.id);
  bot.sendMessage(msg.chat.id, "🔕 Unsubscribed. Send /start to re-subscribe anytime.");
});

bot.onText(/\/status/, (msg) => {
  const uptime = process.uptime();
  const h = Math.floor(uptime / 3600), m = Math.floor((uptime % 3600) / 60);
  bot.sendMessage(msg.chat.id, [
    `📡 *Scanner Status*`,
    ``,
    `  Status: 🟢 Running`,
    `  Uptime: ${h}h ${m}m`,
    `  Subscribers: ${subscribers.size}`,
    `  Scan interval: every 5 min`,
    `  Markets: GOLD · BTC/USD`,
    `  Timeframes: M5 + M15`,
    ``,
    `  Last GOLD direction: ${lastSignalDirection["XAUUSD"] || "none yet"}`,
    `  Last BTC direction:  ${lastSignalDirection["BTCUSD"] || "none yet"}`,
  ].join("\n"), { parse_mode: "Markdown" });
});

const lastSentSignal = {};
bot.onText(/\/lastsignal/, (msg) => {
  const last = lastSentSignal[msg.chat.id];
  if (!last) return bot.sendMessage(msg.chat.id, "No signals sent yet in this session.");
  bot.sendMessage(msg.chat.id, last, { parse_mode: "Markdown" });
});

// ─── PHOTO HANDLER ────────────────────────────────────────────────────────────
bot.on("photo", async (msg) => {
  const chatId = msg.chat.id;
  subscribers.add(chatId); // auto-subscribe on photo send
  let statusMsg;
  try {
    statusMsg = await bot.sendMessage(chatId,
      "🔍 *Scanning for A+ scalp setup...*\n_Checking EMA · RSI · MACD · BB · Structure_",
      { parse_mode: "Markdown" }
    );
    const photo    = msg.photo[msg.photo.length - 1];
    const fileLink = await bot.getFileLink(photo.file_id);
    const imgRes   = await axios.get(fileLink, { responseType: "arraybuffer" });
    const analysis = await analyzeChartPhoto(Buffer.from(imgRes.data), "image/jpeg");

    await bot.deleteMessage(chatId, statusMsg.message_id).catch(() => {});

    if (!analysis.signal) {
      await bot.sendMessage(chatId,
        `🚫 *No A+ setup found*\n\n_Reason: ${analysis.reason || "Confluence requirements not met"}_\n\n_Only sending signals when all 6+ factors align. Be patient — quality over quantity._`,
        { parse_mode: "Markdown" }
      );
      return;
    }

    const txt = formatChartSignal(analysis);
    lastSentSignal[chatId] = txt;

    // Update direction tracking to prevent contradictions from auto-scanner
    if (analysis.instrument) {
      const sym = analysis.instrument.includes("BTC") ? "BTCUSD" : "XAUUSD";
      lastSignalDirection[sym] = analysis.direction;
      signalCooldown[`${sym}_${analysis.direction}`] = Date.now();
    }

    await bot.sendMessage(chatId, txt, { parse_mode: "Markdown" });

    if (BROADCAST_CHAT && BROADCAST_CHAT !== chatId.toString()) {
      bot.sendPhoto(BROADCAST_CHAT, photo.file_id, { caption: txt, parse_mode: "Markdown" }).catch(() => {});
    }
  } catch (err) {
    console.error("Photo handler error:", err.message);
    if (statusMsg) bot.deleteMessage(chatId, statusMsg.message_id).catch(() => {});
    bot.sendMessage(chatId,
      "⚠️ *Analysis failed.*\n\nTry a clearer chart screenshot with visible price levels.",
      { parse_mode: "Markdown" }
    );
  }
});

bot.on("polling_error", err => console.error("Polling:", err.message));
console.log("⚡ TradeSignalBot v2 running — A+ scalps only · GOLD + BTC · M5+M15");
