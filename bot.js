require("dotenv").config();

const TelegramBot = require("node-telegram-bot-api");
const { createClient } = require("@supabase/supabase-js");

const token = process.env.BOT_TOKEN;
const ADMIN_ID = Number(process.env.ADMIN_ID);
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_KEY;

if (!token || !ADMIN_ID || !SUPABASE_URL || !SUPABASE_KEY) {
  console.error(
    "Missing required environment variables: BOT_TOKEN, ADMIN_ID, SUPABASE_URL, SUPABASE_KEY",
  );
  process.exit(1);
}

const DEFAULT_HOLD_HOURS = 48;
const DEFAULT_VERIFY_SECONDS = 600;

let inMemoryHoldHours = DEFAULT_HOLD_HOURS;
let inMemoryVerifySeconds = DEFAULT_VERIFY_SECONDS;
let cachedWorkRate = null;
let cachedBotActive = null;
let cachedWithdrawEnabled = null;
let cachedCountries = null;
let cachedSettingsRow = null;

let lastSettingsFetchMs = 0;
let lastCountriesFetchMs = 0;

const userStateCache = new Map();
const joinCheckCache = new Map();
const USER_CACHE_TTL_MS = 10000;
const JOIN_CACHE_TTL_MS = 20000;
const SETTINGS_CACHE_TTL_MS = 5000;
const COUNTRIES_CACHE_TTL_MS = 5000;

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const bot = new TelegramBot(token, {
  polling: {
    interval: 50,
    autoStart: true,
    params: { timeout: 10, limit: 100 },
  },
});

const REQUIRED_CHATS = [
  {
    title: "𝗣𝗔𝗦𝗦𝗜𝗩𝗘ᵖᵃʸ - 𝗡𝗘𝗫𝗔",
    chatId: -1002281961919,
    url: "https://t.me/passivepay_nexa",
  },
  {
    title: "Virtual Number Support",
    chatId: -1005607182022,
    url: "https://t.me/virtual_number_nexa",
  },
];

function isPrivateChat(msg) {
  return msg?.chat?.type === "private";
}

bot.on("polling_error", (err) => {
  console.error("Polling Error:", err?.code || err?.message || err);
});

process.on("unhandledRejection", (err) => {
  console.error("Unhandled Rejection:", err);
});

process.on("uncaughtException", (err) => {
  console.error("Uncaught Exception:", err);
});

function ackCallback(queryId, options = {}) {
  return bot.answerCallbackQuery(queryId, options).catch(() => {});
}

function toStylishTitle(str) {
  const map = {
    A: "𝗔",
    B: "𝗕",
    C: "𝗖",
    D: "𝗗",
    E: "𝗘",
    F: "𝗙",
    G: "𝗚",
    H: "𝗛",
    I: "𝗜",
    J: "𝗝",
    K: "𝗞",
    L: "𝗟",
    M: "𝗠",
    N: "𝗡",
    O: "𝗢",
    P: "𝗣",
    Q: "𝗤",
    R: "𝗥",
    S: "𝗦",
    T: "𝗧",
    U: "𝗨",
    V: "𝗩",
    W: "𝗪",
    X: "𝗫",
    Y: "𝗬",
    Z: "𝗭",
    a: "𝗮",
    b: "𝗯",
    c: "𝗰",
    d: "𝗱",
    e: "𝗲",
    f: "𝗳",
    g: "𝗴",
    h: "𝗵",
    i: "𝗶",
    j: "𝗷",
    k: "𝗸",
    l: "𝗹",
    m: "𝗺",
    n: "𝗻",
    o: "𝗼",
    p: "𝗽",
    q: "𝗾",
    r: "𝗿",
    s: "𝘀",
    t: "𝘁",
    u: "𝘂",
    v: "𝘃",
    w: "𝘄",
    x: "𝘅",
    y: "𝘆",
    z: "𝘇",
    0: "𝟬",
    1: "𝟭",
    2: "𝟮",
    3: "𝟯",
    4: "𝟰",
    5: "𝟱",
    6: "𝟲",
    7: "𝟳",
    8: "𝟴",
    9: "𝟵",
  };
  return String(str)
    .split("")
    .map((ch) => map[ch] || ch)
    .join("");
}

function highlightNumberBlock(num) {
  const clean = String(num || "N/A").trim();
  return `\n📱 *Number:*\n╭──────────────╮\n┃  \`${clean}\`  ┃\n╰──────────────╯\n`;
}

function highlightSuccessBox(label = "SUCCESS") {
  const clean = String(label || "SUCCESS").trim();
  return `\n✅ *${toStylishTitle(clean)}*\n╔══════════════╗\n║   🟢 *${clean}*   ║\n╚══════════════╝\n`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sanitizeButtonText(val, maxLen = 40) {
  const cleaned = String(val ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:[^\uD800-\uDBFF]|^)[\uDC00-\uDFFF]/g,
      "",
    )
    .trim();
  const sliced =
    cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
  return sliced || "Button";
}

function escapeMarkdownText(val) {
  return String(val ?? "").replace(/([_*`\[])/g, "\\$1");
}

function escapeUnderscoresForMarkdown(str) {
  return String(str ?? "").replace(/_/g, "\\_");
}

function sendInstant(chatId, text, options = {}) {
  return bot.sendMessage(chatId, text, {
    parse_mode: "Markdown",
    ...options,
  });
}

async function getBotSettingsSnapshot(forceFresh = false) {
  const now = Date.now();
  if (
    !forceFresh &&
    cachedSettingsRow &&
    now - lastSettingsFetchMs < SETTINGS_CACHE_TTL_MS
  ) {
    return cachedSettingsRow;
  }

  const { data, error } = await supabase
    .from("bot_settings")
    .select("*")
    .eq("id", "default")
    .maybeSingle();

  lastSettingsFetchMs = now;

  if (!error && data) {
    cachedSettingsRow = data;
    if (typeof data.bot_active === "boolean") cachedBotActive = data.bot_active;
    if (typeof data.withdraw_enabled === "boolean")
      cachedWithdrawEnabled = data.withdraw_enabled;
    if (data.work_rate !== undefined && data.work_rate !== null) {
      cachedWorkRate = Number(data.work_rate) || 0;
    }
    const h = Number(data.hold_hours);
    if (!isNaN(h) && h > 0) inMemoryHoldHours = h;
    const s = Number(data.verify_seconds ?? data.hold_seconds);
    if (!isNaN(s) && s > 0) inMemoryVerifySeconds = Math.round(s);
    return data;
  }

  return cachedSettingsRow || null;
}

async function checkUserJoinedAllRequired(userId, forceFresh = false) {
  if (!REQUIRED_CHATS || REQUIRED_CHATS.length === 0) {
    return { ok: true, missing: [] };
  }

  const numUserId = Number(userId);
  const now = Date.now();
  const cached = joinCheckCache.get(numUserId);

  if (
    !forceFresh &&
    cached &&
    now - cached.checkedAt < JOIN_CACHE_TTL_MS &&
    cached.result.ok
  ) {
    return cached.result;
  }

  const allowedStatuses = new Set(["member", "administrator", "creator"]);
  const results = await Promise.all(
    REQUIRED_CHATS.map(async (item) => {
      try {
        const member = await bot.getChatMember(item.chatId, numUserId);
        const ok = Boolean(member && allowedStatuses.has(member.status));
        return { item, ok };
      } catch (_) {
        return { item, ok: false };
      }
    }),
  );

  const missing = results.filter((r) => !r.ok).map((r) => r.item);
  const result = {
    ok: missing.length === 0,
    missing,
  };

  if (result.ok) {
    joinCheckCache.set(numUserId, { result, checkedAt: now });
  } else {
    joinCheckCache.delete(numUserId);
  }

  return result;
}

function sendForceJoinPrompt(chatId, missingList = REQUIRED_CHATS) {
  const buttons = missingList.map((item) => [
    {
      text: sanitizeButtonText(`🔗 Join ${item.title}`),
      url: item.url,
    },
  ]);

  buttons.push([
    {
      text: "✅ Verify Access",
      callback_data: "force_join_verify",
    },
  ]);

  return bot.sendMessage(
    chatId,
    `🛡️ *${toStylishTitle("Membership Check Required")}*\n` +
      `━━━━━━━━━━━━━━━━━━━━\n` +
      `To unlock full access to *NEXA TG SELL*, please join our official *Group* and *Channel* first.\n\n` +
      `• *Step 1:* Tap the join buttons below to enter every required chat.\n` +
      `• *Step 2:* Once joined, tap *✅ Verify Access* to continue.`,
    {
      parse_mode: "Markdown",
      reply_markup: {
        inline_keyboard: buttons,
        remove_keyboard: true,
      },
    },
  );
}

const mainKeyboard = {
  reply_markup: {
    keyboard: [
      [{ text: "📊 Report Check" }, { text: "👤 Profile" }],
      [{ text: "💸 Withdraw" }, { text: "🌍 Capacity" }],
    ],
    resize_keyboard: true,
  },
};

const adminKeyboard = {
  reply_markup: {
    keyboard: [
      [{ text: "📊 Report Check" }, { text: "👤 Profile" }],
      [{ text: "💸 Withdraw" }, { text: "🌍 Capacity" }],
      [{ text: "📊 Admin Dashboard" }],
    ],
    resize_keyboard: true,
  },
};

function getKeyboardForChat(chatId) {
  return Number(chatId) === Number(ADMIN_ID) ? adminKeyboard : mainKeyboard;
}

const digitForceReply = {
  reply_markup: {
    force_reply: true,
    selective: true,
    input_field_placeholder: "Reply with your digit / OTP...",
  },
};

function getDhakaTimeInfo(dateObj = new Date()) {
  const validDate =
    dateObj instanceof Date && !isNaN(dateObj.getTime()) ? dateObj : new Date();
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Dhaka",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(validDate);

  const year = parts.find((p) => p.type === "year").value;
  const month = parts.find((p) => p.type === "month").value;
  const day = parts.find((p) => p.type === "day").value;

  const reportDate = `${year}-${month}-${day}`;
  const reportMonth = `${year}-${month}`;

  const displayDate = validDate.toLocaleDateString("en-GB", {
    timeZone: "Asia/Dhaka",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  });
  const displayTime = validDate.toLocaleTimeString("en-US", {
    timeZone: "Asia/Dhaka",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  });

  return {
    reportDate,
    reportMonth,
    fullDateTime: `${displayDate} ${displayTime}`,
  };
}

function getPreviousMonthKey(currentMonthKey) {
  const [yearStr, monthStr] = currentMonthKey.split("-");
  let year = Number(yearStr);
  let month = Number(monthStr) - 1;

  if (month < 1) {
    month = 12;
    year -= 1;
  }

  return `${year}-${String(month).padStart(2, "0")}`;
}

function resolveRowDateAndMonth(row) {
  if (row.report_date && row.report_month) {
    return {
      dateKey: row.report_date,
      monthKey: row.report_month,
    };
  }
  const info = getDhakaTimeInfo(
    row.created_at ? new Date(row.created_at) : new Date(),
  );
  return {
    dateKey: row.report_date || info.reportDate,
    monthKey: row.report_month || info.reportMonth,
  };
}

function formatRemainingDuration(diffMs) {
  const safeMs = Math.max(0, Number(diffMs) || 0);
  const totalMinutes = Math.ceil(safeMs / (60 * 1000));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return `${hours}h ${minutes}m`;
}

async function getBotActiveStatus(forceFresh = false) {
  const snap = await getBotSettingsSnapshot(forceFresh);
  if (typeof snap?.bot_active === "boolean") {
    cachedBotActive = snap.bot_active;
    return cachedBotActive;
  }
  return cachedBotActive ?? true;
}

async function setBotActiveStatus(active) {
  const cleanVal = Boolean(active);
  cachedBotActive = cleanVal;
  cachedSettingsRow = {
    ...(cachedSettingsRow || { id: "default" }),
    bot_active: cleanVal,
  };
  lastSettingsFetchMs = Date.now();

  const { error } = await supabase.from("bot_settings").upsert(
    {
      id: "default",
      bot_active: cleanVal,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "id" },
  );

  if (error && error.code !== "PGRST204") {
    console.error("Bot Active Toggle Error:", error);
    return false;
  }
  return true;
}

function sendBotMaintenanceNotice(chatId) {
  return sendInstant(
    chatId,
    `🛠️ *Bot Under Maintenance*\nBot is under maintenance. Please try again later.`,
    getKeyboardForChat(chatId),
  );
}

async function getHoldHours(forceFresh = false) {
  const snap = await getBotSettingsSnapshot(forceFresh);
  const dbHours = Number(snap?.hold_hours);
  if (!isNaN(dbHours) && dbHours > 0) {
    inMemoryHoldHours = dbHours;
    return dbHours;
  }
  return inMemoryHoldHours || DEFAULT_HOLD_HOURS;
}

async function setHoldHours(hoursValue) {
  const cleanHours = Number(hoursValue);
  if (isNaN(cleanHours) || cleanHours <= 0) return false;

  inMemoryHoldHours = cleanHours;
  cachedSettingsRow = {
    ...(cachedSettingsRow || { id: "default" }),
    hold_hours: cleanHours,
  };
  lastSettingsFetchMs = Date.now();

  const { error } = await supabase.from("bot_settings").upsert(
    {
      id: "default",
      hold_hours: cleanHours,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "id" },
  );

  if (error && error.code !== "PGRST204") {
    console.error("Hold Hours Update Error:", error);
  }
  return true;
}

async function getVerifySeconds(forceFresh = false) {
  const snap = await getBotSettingsSnapshot(forceFresh);
  const dbSec = Number(snap?.verify_seconds ?? snap?.hold_seconds);
  if (!isNaN(dbSec) && dbSec > 0) {
    inMemoryVerifySeconds = Math.round(dbSec);
    return inMemoryVerifySeconds;
  }
  return inMemoryVerifySeconds || DEFAULT_VERIFY_SECONDS;
}

async function setVerifySeconds(secondsValue) {
  const cleanSec = Math.round(Number(secondsValue));
  if (isNaN(cleanSec) || cleanSec <= 0) return false;

  inMemoryVerifySeconds = cleanSec;
  cachedSettingsRow = {
    ...(cachedSettingsRow || { id: "default" }),
    verify_seconds: cleanSec,
  };
  lastSettingsFetchMs = Date.now();

  const { error } = await supabase.from("bot_settings").upsert(
    {
      id: "default",
      verify_seconds: cleanSec,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "id" },
  );

  if (error && error.code !== "PGRST204") {
    console.error("Verify Seconds Update Error:", error);
  }
  return true;
}

function getHoldExpiryMs(row, fallbackHoldHours = DEFAULT_HOLD_HOURS) {
  if (row.hold_expires_at) {
    const exp = new Date(row.hold_expires_at).getTime();
    if (!isNaN(exp)) return exp;
  }
  if (row.review_expires_at) {
    const exp = new Date(row.review_expires_at).getTime();
    if (!isNaN(exp)) return exp;
  }
  const holdDurationMs =
    (Number(fallbackHoldHours) || DEFAULT_HOLD_HOURS) * 60 * 60 * 1000;
  if (row.digit_verified_at) {
    const vTime = new Date(row.digit_verified_at).getTime();
    if (!isNaN(vTime)) return vTime + holdDurationMs;
  }
  if (row.created_at) {
    const cTime = new Date(row.created_at).getTime();
    if (!isNaN(cTime)) return cTime + holdDurationMs;
  }
  return Date.now() + holdDurationMs;
}

function getTelegramFullName(from) {
  if (!from) return "Unknown User";
  const fullName = [from.first_name, from.last_name]
    .filter(Boolean)
    .join(" ")
    .trim();
  return fullName || from.username || `User ${from.id}`;
}

function isValidNumberInput(input) {
  const cleaned = String(input || "").trim();
  const digits = cleaned.replace(/\D/g, "");
  return /^[0-9+\-\s()]+$/.test(cleaned) && digits.length >= 5;
}

function normalizePhoneDigits(numStr) {
  return String(numStr || "").replace(/\D/g, "");
}

function formatNumberValue(num) {
  const val = Number(num) || 0;
  return Number.isInteger(val) ? String(val) : val.toFixed(2);
}

function formatAmount(num) {
  return `$${formatNumberValue(num)}`;
}

function detectCountryFromNumber(phoneInput, countries = []) {
  const digits = normalizePhoneDigits(phoneInput);
  if (!digits) {
    return { country: null, dialCode: null, digits };
  }

  const knownCodes = [
    { code: "880", names: ["bangladesh", "bd"] },
    { code: "86", names: ["china", "cn"] },
    { code: "1", names: ["usa", "canada", "usa/canada", "us", "ca"] },
    { code: "91", names: ["india", "in"] },
    { code: "44", names: ["uk", "united kingdom", "gb"] },
    { code: "92", names: ["pakistan", "pk"] },
    { code: "62", names: ["indonesia", "id"] },
    { code: "84", names: ["vietnam", "vn"] },
    { code: "66", names: ["thailand", "th"] },
    { code: "60", names: ["malaysia", "my"] },
    { code: "966", names: ["saudi arabia", "saudi", "ksa"] },
    { code: "971", names: ["uae", "dubai"] },
  ];

  for (const c of countries) {
    const lowerName = String(c.country_name || "")
      .trim()
      .toLowerCase();
    const matchedCodeObj = knownCodes.find((item) =>
      item.names.some(
        (n) =>
          lowerName === n || lowerName.includes(n) || n.includes(lowerName),
      ),
    );
    if (matchedCodeObj && digits.startsWith(matchedCodeObj.code)) {
      return { country: c, dialCode: matchedCodeObj.code, digits };
    }
  }

  for (const item of knownCodes) {
    if (digits.startsWith(item.code)) {
      const matchedDbCountry = countries.find((c) => {
        const lowerName = String(c.country_name || "")
          .trim()
          .toLowerCase();
        return item.names.some(
          (n) =>
            lowerName === n || lowerName.includes(n) || n.includes(lowerName),
        );
      });
      return {
        country: matchedDbCountry || null,
        dialCode: item.code,
        digits,
      };
    }
  }

  return { country: null, dialCode: null, digits };
}

function getCountryRateForReport(country, fallbackRate = 0) {
  if (!country) return Number(fallbackRate) || 0;
  const r = Number(country.rate);
  if (!isNaN(r) && r > 0) return r;
  const nr = Number(country.new_rate);
  if (!isNaN(nr) && nr > 0) return nr;
  const sr = Number(country.spam_rate);
  if (!isNaN(sr) && sr > 0) return sr;
  return Number(fallbackRate) || 0;
}

async function restoreCountryCapacityForReport(report) {
  if (!report) return null;

  const countries = await getAllCountries(false, true);
  let targetCountry = null;

  if (report.country_id) {
    targetCountry =
      countries.find((c) => Number(c.id) === Number(report.country_id)) || null;
  }
  if (!targetCountry && report.country_name) {
    const cleanName = String(report.country_name).trim().toLowerCase();
    targetCountry =
      countries.find(
        (c) =>
          String(c.country_name || "")
            .trim()
            .toLowerCase() === cleanName,
      ) || null;
  }
  if (!targetCountry && report.report_number) {
    targetCountry =
      detectCountryFromNumber(report.report_number, countries).country || null;
  }

  if (!targetCountry) return null;

  const currentCap = Number(targetCountry.total_capacity) || 0;
  const restoredCap = currentCap + 1;

  const { error } = await supabase
    .from("country_capacities")
    .update({
      total_capacity: restoredCap,
      updated_at: new Date().toISOString(),
    })
    .eq("id", targetCountry.id);

  if (error) {
    console.error("Capacity Restore Error:", error);
    return null;
  }

  cachedCountries = null;
  return {
    ...targetCountry,
    total_capacity: restoredCap,
  };
}

function parseFlagAndCountry(rawInput) {
  const trimmed = String(rawInput || "").trim();
  if (!trimmed) {
    return {
      ok: false,
      error: "❌ Flag এবং Country Name লিখুন (যেমন: `🇨🇳 China`)।",
    };
  }

  const parts = trimmed.split(/\s+/);
  let flag = "🌍";
  let countryName = trimmed;

  if (parts.length >= 2) {
    flag = parts[0];
    countryName = parts.slice(1).join(" ").trim();
  }

  if (!countryName) {
    return { ok: false, error: "❌ Country Name লিখুন (যেমন: `🇨🇳 China`)।" };
  }

  return {
    ok: true,
    flag,
    country_name: countryName,
  };
}

function parseRateNewSpamCapacity(rawInput) {
  const parts = String(rawInput || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  if (parts.length < 4) {
    return {
      ok: false,
      error:
        "❌ Space দিয়ে *Free*, *New*, *Spam* এবং *Capacity* লিখুন।\n\nউদাহরণ:\n`0.23 0.25 0.15 1200`",
    };
  }

  const rate = Number(parts[0]);
  const newRate = Number(parts[1]);
  const spamRate = Number(parts[2]);
  const capacity = Number(parts[3]);

  if (
    isNaN(rate) ||
    rate < 0 ||
    isNaN(newRate) ||
    newRate < 0 ||
    isNaN(spamRate) ||
    spamRate < 0 ||
    isNaN(capacity) ||
    capacity < 0
  ) {
    return {
      ok: false,
      error: "❌ সবগুলো সঠিক সংখ্যা হতে হবে। যেমন:\n`0.23 0.25 0.15 1200`",
    };
  }

  return {
    ok: true,
    rate,
    new_rate: newRate,
    spam_rate: spamRate,
    total_capacity: Math.round(capacity),
  };
}

function formatCountryLine(c) {
  const flag = c.flag || "🌍";
  const r = formatAmount(c.rate);
  const nr = formatAmount(c.new_rate);
  const sr = formatAmount(c.spam_rate);
  const cap = Number(c.total_capacity) || 0;
  return `${flag} *${c.country_name}*\n   • Free: *${r}* | New: *${nr}* | Spam: *${sr}* | Capacity: *${cap}*`;
}

async function getAllCountries(onlyActive = false, forceFresh = false) {
  const now = Date.now();
  if (
    !forceFresh &&
    cachedCountries &&
    now - lastCountriesFetchMs < COUNTRIES_CACHE_TTL_MS
  ) {
    return onlyActive
      ? cachedCountries.filter((c) => c.is_active === true)
      : cachedCountries;
  }

  const { data, error } = await supabase
    .from("country_capacities")
    .select("*")
    .order("id", { ascending: true });

  if (error) {
    console.error("Country Fetch Error:", error);
    return cachedCountries || [];
  }

  cachedCountries = data || [];
  lastCountriesFetchMs = now;
  return onlyActive
    ? cachedCountries.filter((c) => c.is_active === true)
    : cachedCountries;
}

async function sendCountryCapacityOverview(chatId) {
  const countries = await getAllCountries(true);

  if (countries.length === 0) {
    return sendInstant(
      chatId,
      `🌍 *${toStylishTitle("Capacity")}*\n━━━━━━━━━━━━━━━━━━━━\n_এখনো কোনো দেশ যুক্ত করা হয়নি।_`,
      getKeyboardForChat(chatId),
    );
  }

  let textOut = `🌍 *${toStylishTitle("Capacity")}*\n━━━━━━━━━━━━━━━━━━━━\n\n`;
  countries.forEach((c, idx) => {
    textOut += `${idx + 1}. ${formatCountryLine(c)}\n\n`;
  });

  return sendInstant(chatId, textOut.trim(), getKeyboardForChat(chatId));
}

async function sendCountryButtonsList(adminChatId) {
  const countries = await getAllCountries(false, true);

  if (countries.length === 0) {
    return sendInstant(
      adminChatId,
      `🌍 *${toStylishTitle("Capacity")}*\n━━━━━━━━━━━━━━━━━━━━\n_কোনো দেশ যুক্ত করা নেই। আগে ➕ Add Country দিন।_`,
      {
        reply_markup: {
          inline_keyboard: [
            [{ text: "➕ Add Country", callback_data: "cap_add_prompt" }],
          ],
        },
      },
    );
  }

  const buttons = countries.map((c) => [
    {
      text: `${c.flag || "🌍"} ${c.country_name} (${formatAmount(c.rate)} | ${formatAmount(c.new_rate)} | ${formatAmount(c.spam_rate)} | ${c.total_capacity})`,
      callback_data: `cap_pick_${c.id}`,
    },
  ]);

  return sendInstant(
    adminChatId,
    `🌍 *${toStylishTitle("Select Country")}*\n━━━━━━━━━━━━━━━━━━━━\n_Free, New, Spam ও Capacity সেট করতে দেশের নামে চাপুন:_`,
    {
      reply_markup: { inline_keyboard: buttons },
    },
  );
}

async function getUserWorkRate(forceFresh = false) {
  const snap = await getBotSettingsSnapshot(forceFresh);
  if (snap && snap.work_rate !== undefined && snap.work_rate !== null) {
    cachedWorkRate = Number(snap.work_rate) || 0;
    return cachedWorkRate;
  }
  return cachedWorkRate ?? 0;
}

async function setUserWorkRate(rateValue) {
  const cleanRate = Number(rateValue);
  cachedWorkRate = cleanRate;
  cachedSettingsRow = {
    ...(cachedSettingsRow || { id: "default" }),
    work_rate: cleanRate,
  };
  lastSettingsFetchMs = Date.now();

  const { error } = await supabase.from("bot_settings").upsert(
    {
      id: "default",
      work_rate: cleanRate,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "id" },
  );

  if (error) {
    console.error("Account Rate Update Error:", error);
    return false;
  }
  return true;
}

async function getWithdrawSystemEnabled(forceFresh = false) {
  const snap = await getBotSettingsSnapshot(forceFresh);
  if (typeof snap?.withdraw_enabled === "boolean") {
    cachedWithdrawEnabled = snap.withdraw_enabled;
    return cachedWithdrawEnabled;
  }
  return cachedWithdrawEnabled ?? true;
}

async function setWithdrawSystemEnabled(enabled) {
  const cleanVal = Boolean(enabled);
  cachedWithdrawEnabled = cleanVal;
  cachedSettingsRow = {
    ...(cachedSettingsRow || { id: "default" }),
    withdraw_enabled: cleanVal,
  };
  lastSettingsFetchMs = Date.now();

  const { error } = await supabase.from("bot_settings").upsert(
    {
      id: "default",
      withdraw_enabled: cleanVal,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "id" },
  );

  if (error && error.code !== "PGRST204") {
    console.error("Withdraw System Toggle Error:", error);
    return false;
  }
  return true;
}

function sendWithdrawClosedNotice(chatId) {
  return sendInstant(
    chatId,
    `🔒 *${toStylishTitle("Withdraw Closed")}*\n` +
      `━━━━━━━━━━━━━━━━━━━━\n` +
      `বর্তমানে *Withdraw System* বন্ধ রয়েছে।\n` +
      `_অ্যাডমিন উইথড্র চালু করলে আপনি উইথড্র করতে পারবেন।_`,
    getKeyboardForChat(chatId),
  );
}

function setCachedUserState(chatId, row) {
  userStateCache.set(Number(chatId), {
    data: row,
    cachedAt: Date.now(),
  });
}

async function getUserState(chatId, useCache = true) {
  const numId = Number(chatId);
  const cached = userStateCache.get(numId);
  if (useCache && cached && Date.now() - cached.cachedAt < USER_CACHE_TTL_MS) {
    return cached.data;
  }

  const { data, error } = await supabase
    .from("name_verifications")
    .select("*")
    .eq("chat_id", numId)
    .maybeSingle();

  if (!error) {
    setCachedUserState(numId, data || null);
    return data || null;
  }

  await sleep(40);
  const retry = await supabase
    .from("name_verifications")
    .select("*")
    .eq("chat_id", numId)
    .maybeSingle();

  if (!retry.error) {
    setCachedUserState(numId, retry.data || null);
    return retry.data || null;
  }

  console.error("Supabase Select Error:", retry.error);
  return cached?.data || null;
}

async function upsertUserState(chatId, data) {
  const numId = Number(chatId);
  const existing = await getUserState(numId, true);

  let nextStep = data.step ?? existing?.step ?? "VERIFIED";
  if (existing?.step === "VERIFIED" && nextStep === "PENDING_VERIFY") {
    nextStep = "VERIFIED";
  }

  const payload = {
    ...(existing || {}),
    chat_id: numId,
    ...data,
    step: nextStep,
    updated_at: new Date().toISOString(),
  };

  setCachedUserState(numId, payload);

  const { error } = await supabase
    .from("name_verifications")
    .upsert(payload, { onConflict: "chat_id" });

  if (error) {
    if (error.code === "PGRST204") {
      const safePayload = { ...payload };
      delete safePayload.is_blocked;
      delete safePayload.wallet_balance;
      delete safePayload.new_balance;
      delete safePayload.username;
      const { error: retryErr } = await supabase
        .from("name_verifications")
        .upsert(safePayload, { onConflict: "chat_id" });
      if (retryErr) console.error("Supabase Upsert Retry Error:", retryErr);
      return;
    }
    console.error("Supabase Upsert Error:", error);
  }
}

async function updateReportById(reportId, updates) {
  const { error } = await supabase
    .from("user_reports")
    .update(updates)
    .eq("id", reportId);

  if (error) {
    if (error.code === "PGRST204") {
      const safeUpdates = { ...updates };
      delete safeUpdates.hold_expires_at;
      delete safeUpdates.review_expires_at;
      delete safeUpdates.digit_verified_at;
      delete safeUpdates.country_id;
      delete safeUpdates.country_name;
      delete safeUpdates.rate_earned;
      const { error: retryErr } = await supabase
        .from("user_reports")
        .update(safeUpdates)
        .eq("id", reportId);
      if (retryErr)
        console.error("Supabase Report Update Retry Error:", retryErr);
      return;
    }
    console.error("Supabase Report Update Error:", error);
  }
}

async function getTodayAdminReportCounts() {
  const timeInfo = getDhakaTimeInfo();
  const { data: rows, error } = await supabase
    .from("user_reports")
    .select("status, report_date, report_month, created_at")
    .eq("report_date", timeInfo.reportDate);

  if (error || !rows) {
    return { pending: 0, success: 0, frozen: 0 };
  }

  let pending = 0;
  let success = 0;
  let frozen = 0;

  for (const row of rows) {
    if (row.status === "PENDING_26H") pending += 1;
    else if (row.status === "DIGIT_SUCCESS") success += 1;
    else if (row.status === "FROZEN") frozen += 1;
  }

  return { pending, success, frozen };
}

async function processMatured26hReports() {
  return;
}

async function getPending26hInfo(chatId) {
  const { data, error } = await supabase
    .from("user_reports")
    .select(
      "status, hold_expires_at, review_expires_at, digit_verified_at, created_at",
    )
    .eq("chat_id", Number(chatId))
    .in("status", ["PENDING_26H", "PENDING", "DIGIT_RECEIVED"]);

  if (error || !data || data.length === 0) {
    return { count: 0, maxRemainingMs: 0, remainingText: "0h 0m" };
  }

  const currentHoldHours = await getHoldHours();
  const nowMs = Date.now();
  let maxRemainingMs = 0;

  for (const row of data) {
    const expMs = getHoldExpiryMs(row, currentHoldHours);
    const rem = Math.max(0, expMs - nowMs);
    if (rem > maxRemainingMs) maxRemainingMs = rem;
  }

  return {
    count: data.length,
    maxRemainingMs,
    remainingText: formatRemainingDuration(maxRemainingMs),
  };
}

async function manuallyApprovePendingReport(reportId) {
  const report = await getReportById(reportId);
  if (!report) {
    return { ok: false, message: "রিপোর্ট খুঁজে পাওয়া যায়নি।" };
  }
  if (report.status === "DIGIT_SUCCESS") {
    return {
      ok: false,
      message: "এই নম্বরটি ইতিমধ্যেই Final Success করা হয়েছে।",
    };
  }
  if (report.status === "FROZEN") {
    return { ok: false, message: "এই নম্বরটি Frozen অবস্থায় আছে।" };
  }

  const [fallbackRate, countries, userState] = await Promise.all([
    getUserWorkRate(),
    getAllCountries(false),
    getUserState(report.chat_id, false),
  ]);

  const matchedCountry =
    countries.find((c) => Number(c.id) === Number(report.country_id)) ||
    detectCountryFromNumber(report.report_number, countries).country;

  const earnedRate =
    Number(report.rate_earned) > 0
      ? Number(report.rate_earned)
      : getCountryRateForReport(matchedCountry, fallbackRate);

  const maturedTime = getDhakaTimeInfo();
  const uid = Number(report.chat_id);
  const nextSuccessCount = Number(userState?.success_count || 0) + 1;
  const nextWithdrawableCount = Number(userState?.withdrawable_count || 0) + 1;
  const currentNewBalance = Number(userState?.new_balance || 0);
  const transferAmount =
    currentNewBalance > 0
      ? Number(Math.min(currentNewBalance, earnedRate).toFixed(4))
      : Number(earnedRate.toFixed(4));
  const nextNewBalance = Number(
    Math.max(0, currentNewBalance - transferAmount).toFixed(4),
  );
  const nextWalletBalance = Number(
    (Number(userState?.wallet_balance || 0) + transferAmount).toFixed(4),
  );

  await Promise.all([
    updateReportById(report.id, {
      status: "DIGIT_SUCCESS",
      country_id: matchedCountry?.id || report.country_id || null,
      country_name: matchedCountry?.country_name || report.country_name || null,
      rate_earned: earnedRate,
      report_date: report.report_date || maturedTime.reportDate,
      report_month: report.report_month || maturedTime.reportMonth,
      created_at_dhaka: report.created_at_dhaka || maturedTime.fullDateTime,
    }),
    upsertUserState(uid, {
      step: "VERIFIED",
      success_count: nextSuccessCount,
      withdrawable_count: nextWithdrawableCount,
      wallet_balance: nextWalletBalance,
      new_balance: nextNewBalance,
    }),
  ]);

  const remainingPending = await getPending26hInfo(uid);
  sendInstant(
    uid,
    `✅ *${toStylishTitle("Wallet Dollar Added")}*\n` +
      `━━━━━━━━━━━━━━━━━━━━\n` +
      `📱 *Number:* \`${report.report_number || "N/A"}\`\n` +
      `• *Approved:* *+1*\n` +
      `• *Added to Wallet:* *+${formatAmount(transferAmount)}*\n` +
      `• *New Balance:* *${formatAmount(nextNewBalance)}*\n` +
      `• *Wallet Balance:* *${formatAmount(nextWalletBalance)}*\n` +
      `• *Remaining Pending:* *${remainingPending.count}*\n\n` +
      `রিপোর্ট চেকের পর New Balance থেকে *${formatAmount(transferAmount)}* কেটে Wallet Balance-এ যুক্ত হয়েছে।`,
    getKeyboardForChat(uid),
  ).catch(() => {});

  return {
    ok: true,
    report,
    earnedRate,
    nextWalletBalance,
  };
}

async function manuallyApproveUserBatch(
  targetUserId,
  limitCount = null,
  filterDateKey = null,
) {
  const uid = Number(targetUserId);
  if (!uid || isNaN(uid)) {
    return { ok: false, message: "সঠিক User ID পাওয়া যায়নি।" };
  }

  let query = supabase
    .from("user_reports")
    .select("*")
    .eq("chat_id", uid)
    .in("status", ["PENDING_26H", "PENDING", "DIGIT_RECEIVED"])
    .order("id", { ascending: true });

  if (limitCount && Number(limitCount) > 0) {
    query = query.limit(Number(limitCount));
  }

  const { data: rawPendingRows, error } = await query;
  let pendingRows = rawPendingRows || [];
  if (filterDateKey) {
    pendingRows = pendingRows.filter(
      (r) => resolveRowDateAndMonth(r).dateKey === filterDateKey,
    );
  }

  if (error || pendingRows.length === 0) {
    return {
      ok: false,
      message: "এই ইউজারের কোনো Pending নম্বর খুঁজে পাওয়া যায়নি।",
    };
  }

  const [fallbackRate, countries, initialState] = await Promise.all([
    getUserWorkRate(),
    getAllCountries(false),
    getUserState(uid, false),
  ]);

  const maturedTime = getDhakaTimeInfo();
  let runningNewBalance = Number(initialState?.new_balance || 0);
  let runningWalletBalance = Number(initialState?.wallet_balance || 0);
  let runningSuccessCount = Number(initialState?.success_count || 0);
  let runningWithdrawableCount = Number(initialState?.withdrawable_count || 0);
  let totalTransferred = 0;
  let approvedCount = 0;
  const approvedNumbers = [];
  const reportUpdatePromises = [];

  for (const row of pendingRows) {
    const matchedCountry =
      countries.find((c) => Number(c.id) === Number(row.country_id)) ||
      detectCountryFromNumber(row.report_number, countries).country;

    const earnedRate =
      Number(row.rate_earned) > 0
        ? Number(row.rate_earned)
        : getCountryRateForReport(matchedCountry, fallbackRate);

    const transferAmount =
      runningNewBalance > 0
        ? Number(Math.min(runningNewBalance, earnedRate).toFixed(4))
        : Number(earnedRate.toFixed(4));

    runningNewBalance = Number(
      Math.max(0, runningNewBalance - transferAmount).toFixed(4),
    );
    runningWalletBalance = Number(
      (runningWalletBalance + transferAmount).toFixed(4),
    );
    runningSuccessCount += 1;
    runningWithdrawableCount += 1;
    totalTransferred = Number((totalTransferred + transferAmount).toFixed(4));
    approvedCount += 1;
    approvedNumbers.push(row.report_number || "N/A");

    reportUpdatePromises.push(
      updateReportById(row.id, {
        status: "DIGIT_SUCCESS",
        country_id: matchedCountry?.id || row.country_id || null,
        country_name: matchedCountry?.country_name || row.country_name || null,
        rate_earned: earnedRate,
        report_date: row.report_date || maturedTime.reportDate,
        report_month: row.report_month || maturedTime.reportMonth,
        created_at_dhaka: row.created_at_dhaka || maturedTime.fullDateTime,
      }),
    );
  }

  await Promise.all([
    ...reportUpdatePromises,
    upsertUserState(uid, {
      step: "VERIFIED",
      success_count: runningSuccessCount,
      withdrawable_count: runningWithdrawableCount,
      wallet_balance: runningWalletBalance,
      new_balance: runningNewBalance,
    }),
  ]);

  const remainingPending = await getPending26hInfo(uid);
  const previewNums = approvedNumbers
    .slice(0, 8)
    .map((n) => `\`${n}\``)
    .join(", ");
  const moreSuffix =
    approvedNumbers.length > 8 ? ` +${approvedNumbers.length - 8} more` : "";

  sendInstant(
    uid,
    `✅ *${toStylishTitle("Batch Wallet Dollar Added")}*\n` +
      `━━━━━━━━━━━━━━━━━━━━\n` +
      `• *Approved Numbers:* *+${approvedCount}* (${previewNums}${moreSuffix})\n` +
      `• *Total Added to Wallet:* *+${formatAmount(totalTransferred)}*\n` +
      `• *Remaining New Balance:* *${formatAmount(runningNewBalance)}*\n` +
      `• *Wallet Balance:* *${formatAmount(runningWalletBalance)}*\n` +
      `• *Remaining Pending:* *${remainingPending.count}*\n\n` +
      `রিপোর্ট চেকের পর New Balance থেকে *${formatAmount(totalTransferred)}* কেটে Wallet Balance-এ যুক্ত হয়েছে।`,
    getKeyboardForChat(uid),
  ).catch(() => {});

  return {
    ok: true,
    approvedCount,
    totalTransferred,
    nextNewBalance: runningNewBalance,
    nextWalletBalance: runningWalletBalance,
    userName:
      initialState?.full_name || pendingRows[0]?.full_name || `User ${uid}`,
    uid,
  };
}

async function manuallyApproveDatePending(targetDateKey) {
  const { data: allPending, error } = await supabase
    .from("user_reports")
    .select("*")
    .eq("status", "PENDING_26H")
    .order("id", { ascending: true });

  if (error || !allPending || allPending.length === 0) {
    return {
      ok: false,
      message: "সাকসেস করার মতো কোনো Pending নম্বর নেই।",
    };
  }

  const dateRows = allPending.filter(
    (r) => resolveRowDateAndMonth(r).dateKey === targetDateKey,
  );

  if (dateRows.length === 0) {
    return {
      ok: false,
      message: `${targetDateKey} তারিখের কোনো Pending নম্বর বাকি নেই।`,
    };
  }

  const byUser = new Map();
  for (const row of dateRows) {
    const uid = Number(row.chat_id);
    if (!byUser.has(uid)) byUser.set(uid, []);
    byUser.get(uid).push(row);
  }

  const [fallbackRate, countries] = await Promise.all([
    getUserWorkRate(),
    getAllCountries(false),
  ]);

  const maturedTime = getDhakaTimeInfo();
  let totalApproved = 0;
  let totalWalletAdded = 0;
  const userSummaries = [];
  const allReportUpdates = [];

  for (const [uid, rows] of byUser.entries()) {
    const initialState = await getUserState(uid, false);
    let runningNewBalance = Number(initialState?.new_balance || 0);
    let runningWalletBalance = Number(initialState?.wallet_balance || 0);
    let runningSuccessCount = Number(initialState?.success_count || 0);
    let runningWithdrawableCount = Number(
      initialState?.withdrawable_count || 0,
    );
    let userAdded = 0;
    const approvedList = [];

    for (const row of rows) {
      const matchedCountry =
        countries.find((c) => Number(c.id) === Number(row.country_id)) ||
        detectCountryFromNumber(row.report_number, countries).country;

      const earnedRate =
        Number(row.rate_earned) > 0
          ? Number(row.rate_earned)
          : getCountryRateForReport(matchedCountry, fallbackRate);

      const transferAmount =
        runningNewBalance > 0
          ? Number(Math.min(runningNewBalance, earnedRate).toFixed(4))
          : Number(earnedRate.toFixed(4));

      runningNewBalance = Number(
        Math.max(0, runningNewBalance - transferAmount).toFixed(4),
      );
      runningWalletBalance = Number(
        (runningWalletBalance + transferAmount).toFixed(4),
      );
      runningSuccessCount += 1;
      runningWithdrawableCount += 1;
      userAdded = Number((userAdded + transferAmount).toFixed(4));
      totalApproved += 1;
      totalWalletAdded = Number((totalWalletAdded + transferAmount).toFixed(4));
      approvedList.push({
        number: row.report_number || "N/A",
        digit: row.digit_code || "-",
        amount: transferAmount,
      });

      allReportUpdates.push(
        updateReportById(row.id, {
          status: "DIGIT_SUCCESS",
          country_id: matchedCountry?.id || row.country_id || null,
          country_name:
            matchedCountry?.country_name || row.country_name || null,
          rate_earned: earnedRate,
          report_date: row.report_date || maturedTime.reportDate,
          report_month: row.report_month || maturedTime.reportMonth,
          created_at_dhaka: row.created_at_dhaka || maturedTime.fullDateTime,
        }),
      );
    }

    allReportUpdates.push(
      upsertUserState(uid, {
        step: "VERIFIED",
        success_count: runningSuccessCount,
        withdrawable_count: runningWithdrawableCount,
        wallet_balance: runningWalletBalance,
        new_balance: runningNewBalance,
      }),
    );

    const userName =
      initialState?.full_name || rows[0]?.full_name || `User ${uid}`;
    if (approvedList.length > 0) {
      const reportLines = approvedList
        .slice(0, 20)
        .map(
          (item, i) =>
            `  ${i + 1}. 📱 \`${escapeMarkdownText(item.number)}\` · 🔢 \`${escapeMarkdownText(item.digit)}\` · *+${formatAmount(item.amount)}*`,
        )
        .join("\n");

      sendInstant(
        uid,
        `🔔 *${toStylishTitle("Report Approved & Wallet Credited")}*\n` +
          `━━━━━━━━━━━━━━━━━━━━\n` +
          `📅 *Date:* *${escapeMarkdownText(targetDateKey)}*\n` +
          `${reportLines}\n\n` +
          `• *Approved Count:* *+${approvedList.length}*\n` +
          `• *Added to Wallet:* *+${formatAmount(userAdded)}*\n` +
          `• *Wallet Balance:* *${formatAmount(runningWalletBalance)}*`,
        getKeyboardForChat(uid),
      ).catch(() => {});
    }

    userSummaries.push({
      uid,
      userName,
      count: approvedList.length,
      added: userAdded,
    });
  }

  await Promise.all(allReportUpdates);

  return {
    ok: true,
    dateKey: targetDateKey,
    totalApproved,
    totalWalletAdded,
    userCount: byUser.size,
    userSummaries,
  };
}

async function manuallyFreezeDatePending(targetDateKey) {
  const { data: allPending, error } = await supabase
    .from("user_reports")
    .select("*")
    .eq("status", "PENDING_26H")
    .order("id", { ascending: true });

  if (error || !allPending || allPending.length === 0) {
    return {
      ok: false,
      message: "ফ্রোজেন করার মতো কোনো Pending নম্বর নেই।",
    };
  }

  const dateRows = allPending.filter(
    (r) => resolveRowDateAndMonth(r).dateKey === targetDateKey,
  );

  if (dateRows.length === 0) {
    return {
      ok: false,
      message: `${targetDateKey} তারিখের কোনো Pending নম্বর বাকি নেই।`,
    };
  }

  const byUser = new Map();
  for (const row of dateRows) {
    const uid = Number(row.chat_id);
    if (!byUser.has(uid)) byUser.set(uid, []);
    byUser.get(uid).push(row);
  }

  const timeInfo = getDhakaTimeInfo();
  await Promise.all(
    dateRows.map((row) => updateReportById(row.id, { status: "FROZEN" })),
  );

  for (const [uid, rows] of byUser.entries()) {
    const numsPreview = rows
      .slice(0, 15)
      .map(
        (r, i) =>
          `  ${i + 1}. 📱 \`${escapeMarkdownText(r.report_number || "N/A")}\` · 🔢 \`${escapeMarkdownText(r.digit_code || "-")}\``,
      )
      .join("\n");

    bot
      .sendMessage(
        uid,
        `🧊 *${toStylishTitle("Date Accounts Frozen")}*\n` +
          `━━━━━━━━━━━━━━━━━━━━\n` +
          `📅 *Date:* *${escapeMarkdownText(targetDateKey)}*\n` +
          `🧊 *Frozen Count:* *${rows.length}*\n\n` +
          `${numsPreview}\n\n` +
          `🕒 _${timeInfo.fullDateTime}_`,
        { parse_mode: "Markdown", ...getKeyboardForChat(uid) },
      )
      .catch(() => {});
  }

  return {
    ok: true,
    dateKey: targetDateKey,
    totalFrozen: dateRows.length,
    userCount: byUser.size,
  };
}

async function manuallyApproveAllRemainingPending() {
  const { data: allPending, error } = await supabase
    .from("user_reports")
    .select("*")
    .eq("status", "PENDING_26H")
    .order("id", { ascending: true });

  if (error || !allPending || allPending.length === 0) {
    return {
      ok: false,
      message: "সাকসেস করার মতো কোনো Pending নম্বর বাকি নেই।",
    };
  }

  const byUser = new Map();
  for (const row of allPending) {
    const uid = Number(row.chat_id);
    if (!byUser.has(uid)) byUser.set(uid, []);
    byUser.get(uid).push(row);
  }

  const [fallbackRate, countries] = await Promise.all([
    getUserWorkRate(),
    getAllCountries(false),
  ]);

  const maturedTime = getDhakaTimeInfo();
  let totalApproved = 0;
  let totalWalletAdded = 0;
  const userSummaries = [];
  const allReportUpdates = [];

  for (const [uid, rows] of byUser.entries()) {
    const initialState = await getUserState(uid, false);
    let runningNewBalance = Number(initialState?.new_balance || 0);
    let runningWalletBalance = Number(initialState?.wallet_balance || 0);
    let runningSuccessCount = Number(initialState?.success_count || 0);
    let runningWithdrawableCount = Number(
      initialState?.withdrawable_count || 0,
    );
    let userAdded = 0;
    const approvedList = [];

    for (const row of rows) {
      const matchedCountry =
        countries.find((c) => Number(c.id) === Number(row.country_id)) ||
        detectCountryFromNumber(row.report_number, countries).country;

      const earnedRate =
        Number(row.rate_earned) > 0
          ? Number(row.rate_earned)
          : getCountryRateForReport(matchedCountry, fallbackRate);

      const transferAmount =
        runningNewBalance > 0
          ? Number(Math.min(runningNewBalance, earnedRate).toFixed(4))
          : Number(earnedRate.toFixed(4));

      runningNewBalance = Number(
        Math.max(0, runningNewBalance - transferAmount).toFixed(4),
      );
      runningWalletBalance = Number(
        (runningWalletBalance + transferAmount).toFixed(4),
      );
      runningSuccessCount += 1;
      runningWithdrawableCount += 1;
      userAdded = Number((userAdded + transferAmount).toFixed(4));
      totalApproved += 1;
      totalWalletAdded = Number((totalWalletAdded + transferAmount).toFixed(4));
      approvedList.push({
        number: row.report_number || "N/A",
        digit: row.digit_code || "-",
        amount: transferAmount,
      });

      allReportUpdates.push(
        updateReportById(row.id, {
          status: "DIGIT_SUCCESS",
          country_id: matchedCountry?.id || row.country_id || null,
          country_name:
            matchedCountry?.country_name || row.country_name || null,
          rate_earned: earnedRate,
          report_date: row.report_date || maturedTime.reportDate,
          report_month: row.report_month || maturedTime.reportMonth,
          created_at_dhaka: row.created_at_dhaka || maturedTime.fullDateTime,
        }),
      );
    }

    allReportUpdates.push(
      upsertUserState(uid, {
        step: "VERIFIED",
        success_count: runningSuccessCount,
        withdrawable_count: runningWithdrawableCount,
        wallet_balance: runningWalletBalance,
        new_balance: runningNewBalance,
      }),
    );

    const userName =
      initialState?.full_name || rows[0]?.full_name || `User ${uid}`;
    if (approvedList.length > 0) {
      const reportLines = approvedList
        .slice(0, 20)
        .map(
          (item, i) =>
            `  ${i + 1}. 📱 \`${escapeMarkdownText(item.number)}\` · 🔢 \`${escapeMarkdownText(item.digit)}\` · *+${formatAmount(item.amount)}*`,
        )
        .join("\n");
      const moreText =
        approvedList.length > 20
          ? `\n  _...এবং আরও ${approvedList.length - 20}টি নম্বর_`
          : "";

      sendInstant(
        uid,
        `🔔 *${toStylishTitle("Report Approved & Wallet Credited")}*\n` +
          `━━━━━━━━━━━━━━━━━━━━\n` +
          `হ্যালো *${escapeMarkdownText(userName)}*, আপনার অনুমোদিত নম্বরগুলোর হিস্ট্রি:\n\n` +
          `${reportLines}${moreText}\n\n` +
          `━━━━━━━━━━━━━━━━━━━━\n` +
          `• *Approved Count:* *+${approvedList.length}*\n` +
          `• *Added to Wallet:* *+${formatAmount(userAdded)}*\n` +
          `• *Remaining New Balance:* *${formatAmount(runningNewBalance)}*\n` +
          `• *Wallet Balance:* *${formatAmount(runningWalletBalance)}*\n` +
          `🕒 _${maturedTime.fullDateTime}_`,
        getKeyboardForChat(uid),
      ).catch(() => {});
    }

    userSummaries.push({
      uid,
      userName,
      count: approvedList.length,
      added: userAdded,
    });
  }

  await Promise.all(allReportUpdates);

  return {
    ok: true,
    totalApproved,
    totalWalletAdded,
    userCount: byUser.size,
    userSummaries,
  };
}

async function getUserWalletSummary(chatId, currentUserState = null) {
  const [state, fallbackRate, countries, unlinkedRes] = await Promise.all([
    currentUserState || getUserState(chatId),
    getUserWorkRate(),
    getAllCountries(false),
    supabase
      .from("user_reports")
      .select("id, rate_earned, country_id, report_number, report_date")
      .eq("chat_id", chatId)
      .eq("status", "DIGIT_SUCCESS")
      .is("withdrawal_id", null),
  ]);

  const unlinkedRows = unlinkedRes.error ? [] : unlinkedRes.data || [];
  let computedDollar = 0;

  for (const r of unlinkedRows) {
    if (Number(r.rate_earned) > 0) {
      computedDollar += Number(r.rate_earned);
    } else {
      const matchedCountry =
        countries.find((c) => Number(c.id) === Number(r.country_id)) ||
        detectCountryFromNumber(r.report_number, countries).country;
      computedDollar += getCountryRateForReport(matchedCountry, fallbackRate);
    }
  }

  const storedCount = Number(state?.withdrawable_count || 0);
  const availCount = Math.max(storedCount, unlinkedRows.length);

  const storedWallet = Number(state?.wallet_balance);
  const hasStoredWallet = !isNaN(storedWallet) && storedWallet > 0;
  const walletBalance =
    availCount <= 0
      ? 0
      : hasStoredWallet
        ? Math.max(storedWallet, computedDollar)
        : computedDollar;

  if (state) {
    const updates = {};
    if (availCount !== storedCount) updates.withdrawable_count = availCount;
    if (!isNaN(storedWallet) && Math.abs(walletBalance - storedWallet) > 1e-6) {
      updates.wallet_balance = walletBalance;
    }
    if (Object.keys(updates).length > 0) {
      await upsertUserState(chatId, updates);
    }
  }

  return {
    availCount,
    walletBalance,
    unlinkedReports: unlinkedRows,
  };
}

async function createUserReport(
  chatId,
  fullName,
  reportNumber,
  countryInfo = null,
) {
  const timeInfo = getDhakaTimeInfo();
  const payload = {
    chat_id: chatId,
    full_name: fullName,
    report_number: reportNumber,
    report_date: timeInfo.reportDate,
    report_month: timeInfo.reportMonth,
    created_at_dhaka: timeInfo.fullDateTime,
    status: "PENDING",
  };

  if (countryInfo?.country) {
    payload.country_id = countryInfo.country.id;
    payload.country_name = countryInfo.country.country_name;
    payload.rate_earned = getCountryRateForReport(countryInfo.country, 0);
  }

  let { data, error } = await supabase
    .from("user_reports")
    .insert([payload])
    .select("id")
    .single();

  if (error && error.code === "PGRST204") {
    delete payload.country_id;
    delete payload.country_name;
    delete payload.rate_earned;
    const retry = await supabase
      .from("user_reports")
      .insert([payload])
      .select("id")
      .single();
    data = retry.data;
    error = retry.error;
  }

  if (error) {
    console.error("Supabase Report Insert Error:", error);
    return null;
  }
  return data;
}

async function handleDirectReportSubmission(
  chatId,
  cleanNumber,
  reporterName,
  kb,
) {
  const botActive = await getBotActiveStatus(true);
  if (!botActive) {
    return sendBotMaintenanceNotice(chatId);
  }

  const inputDigits = normalizePhoneDigits(cleanNumber);

  const [dupRes, countries, fallbackRate] = await Promise.all([
    supabase
      .from("user_reports")
      .select("id, report_number, status")
      .ilike("report_number", `%${inputDigits.slice(-6)}%`)
      .limit(20),
    getAllCountries(true),
    getUserWorkRate(),
  ]);

  if (dupRes.error) {
    console.error("Duplicate Number Check Error:", dupRes.error);
    return sendInstant(
      chatId,
      "❌ নম্বরটি যাচাই করা যায়নি। অনুগ্রহ করে আবার চেষ্টা করুন।",
      kb,
    );
  }

  const matchingRows = (dupRes.data || []).filter((r) => {
    const existingDigits = normalizePhoneDigits(r.report_number || "");
    return (
      (inputDigits && existingDigits && existingDigits === inputDigits) ||
      String(r.report_number || "").trim() === cleanNumber
    );
  });

  const wasRejectedBefore = matchingRows.some(
    (r) =>
      r.status === "NUMBER_REJECTED" ||
      r.status === "DIGIT_REJECTED" ||
      r.status === "REJECTED",
  );

  if (wasRejectedBefore) {
    return sendInstant(
      chatId,
      `🚫 *${toStylishTitle("Rejected Number Not Allowed")}*\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `📱 *Number:* \`${cleanNumber}\`\n` +
        `_এই নম্বরটি আগে *Reject* হয়েছে। যে নম্বর একবার Reject খায়, তা দ্বিতীয়বার দেওয়া যাবে না।_`,
      kb,
    );
  }

  if (matchingRows.length > 0) {
    return sendInstant(
      chatId,
      `⚠️ *${toStylishTitle("Duplicate Number")}*\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `📱 *Number:* \`${cleanNumber}\`\n` +
        `_এই নম্বরটি ইতিমধ্যে জমা দেওয়া হয়েছে। একই নম্বর বারবার পাঠানো যাবে না।_`,
      kb,
    );
  }

  const detected = detectCountryFromNumber(cleanNumber, countries);
  const matchedCountry = detected.country;

  if (!matchedCountry) {
    const codeHint = detected.dialCode ? ` (+${detected.dialCode})` : "";
    return sendInstant(
      chatId,
      `❌ *${toStylishTitle("Country Not Supported")}*\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `📱 *Number:* \`${cleanNumber}\`${codeHint}\n` +
        `_এই নম্বরটির দেশের জন্য বর্তমানে কোনো Capacity বা Rate সেট করা নেই।_`,
      kb,
    );
  }

  const currentCap = Number(matchedCountry.total_capacity) || 0;
  if (currentCap <= 0) {
    return sendInstant(
      chatId,
      `🚫 *${toStylishTitle("Capacity Full")}*\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `${matchedCountry.flag || "🌍"} *${matchedCountry.country_name}*\n` +
        `• *Remaining Capacity:* *0*\n\n` +
        `_এই দেশে বর্তমানে কোনো Capacity বাকি নেই।_`,
      kb,
    );
  }

  const nextCap = Math.max(0, currentCap - 1);
  if (cachedCountries) {
    cachedCountries = cachedCountries.map((c) =>
      Number(c.id) === Number(matchedCountry.id)
        ? { ...c, total_capacity: nextCap }
        : c,
    );
    lastCountriesFetchMs = Date.now();
  }

  const assignedRate = getCountryRateForReport(matchedCountry, fallbackRate);

  const [, savedReport] = await Promise.all([
    supabase
      .from("country_capacities")
      .update({
        total_capacity: nextCap,
        updated_at: new Date().toISOString(),
      })
      .eq("id", matchedCountry.id),
    createUserReport(chatId, reporterName, cleanNumber, {
      country: { ...matchedCountry, rate: assignedRate },
    }),
  ]);

  const reportId = savedReport?.id || 0;

  await Promise.all([
    upsertUserState(chatId, {
      step: "VERIFIED",
      active_report_id: reportId,
      active_report_number: cleanNumber,
    }),
    sendInstant(
      chatId,
      `✅ *${toStylishTitle("Number Submitted")}*\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `📱 *Number:* \`${cleanNumber}\`\n` +
        `🌍 *Country:* ${matchedCountry.flag || "🌍"} *${matchedCountry.country_name}*\n\n` +
        `⏳ *Waiting for OTP...*\n` +
        `_OTP আসলে আপনাকে জানানো হবে, তখন OTP পাঠাবেন।_`,
      kb,
    ),
    bot.sendMessage(
      ADMIN_ID,
      `📥 *${toStylishTitle("New Number Received")}*\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `👤 *Name:* *${reporterName}*\n` +
        `🆔 *TG ID:* \`${chatId}\`\n` +
        `🌍 *Country:* ${matchedCountry.flag || "🌍"} *${matchedCountry.country_name}*\n` +
        `💵 *Rate:* *${formatAmount(assignedRate)}* · 📦 *Left Cap:* *${nextCap}*` +
        `${highlightNumberBlock(cleanNumber)}`,
      {
        parse_mode: "Markdown",
        reply_markup: {
          inline_keyboard: [
            [
              {
                text: "🔢 Send Digit",
                callback_data: `senddigit_${reportId}_${chatId}`,
              },
              {
                text: "❌ Reject",
                callback_data: `rejectnum_${reportId}_${chatId}`,
              },
            ],
          ],
        },
      },
    ),
  ]);
}

async function getReportById(reportId) {
  const { data, error } = await supabase
    .from("user_reports")
    .select("*")
    .eq("id", reportId)
    .maybeSingle();

  if (error) return null;
  return data;
}

async function getWithdrawalById(withdrawalId) {
  const { data, error } = await supabase
    .from("withdrawals")
    .select("*")
    .eq("id", withdrawalId)
    .maybeSingle();

  if (error) return null;
  return data;
}

async function sendUserWithdrawHistory(chatId) {
  const { data: rows, error } = await supabase
    .from("withdrawals")
    .select("*")
    .eq("chat_id", chatId)
    .order("id", { ascending: false })
    .limit(15);

  if (error) {
    return sendInstant(
      chatId,
      "❌ Withdraw History লোড করা যায়নি।",
      getKeyboardForChat(chatId),
    );
  }

  const list = rows || [];
  if (list.length === 0) {
    return sendInstant(
      chatId,
      `📜 *${toStylishTitle("Withdraw History")}*\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `_আপনার এখন পর্যন্ত কোনো Withdraw Request পাওয়া যায়নি।_`,
      getKeyboardForChat(chatId),
    );
  }

  let pendingCount = 0;
  let successCount = 0;
  let rejectedCount = 0;

  for (const w of list) {
    if (w.status === "SUCCESS") successCount += 1;
    else if (w.status === "REJECTED") rejectedCount += 1;
    else pendingCount += 1;
  }

  let outText =
    `📜 *${toStylishTitle("Withdraw History")}* (${list.length})\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `⏳ *Pending:* *${pendingCount}*  ·  ✅ *Success:* *${successCount}*  ·  ❌ *Rejected:* *${rejectedCount}*\n`;

  list.forEach((w, idx) => {
    const statusLabel =
      w.status === "SUCCESS"
        ? "✅ COMPLETED"
        : w.status === "REJECTED"
          ? "❌ REJECTED"
          : "⏳ PENDING";

    outText +=
      `\n${idx + 1}. 🆔 *ID:* \`${w.id}\` · 📌 *${statusLabel}*\n` +
      `    🟡 *${escapeMarkdownText(w.payment_method || "Binance")}* (\`${escapeMarkdownText(w.binance_id || "N/A")}\`)\n` +
      `    🔢 *Count:* *${w.count_used || 0}*  ·  💰 *Amount:* *${formatAmount(w.amount)}*\n` +
      `    📅 *Dates:* ${escapeMarkdownText(w.report_dates || w.created_date || "N/A")}\n` +
      `    🕒 *Time:* _${escapeMarkdownText(w.created_at_dhaka || "N/A")}_`;
  });

  if (outText.length > 3850) {
    outText = `${outText.slice(0, 3800).trim()}\n\n_...সাম্প্রতিক উইথড্র রেকর্ডগুলো প্রদর্শিত হয়েছে।_`;
  }

  return sendInstant(chatId, outText.trim(), getKeyboardForChat(chatId));
}

async function sendPendingNumbersList(
  adminChatId,
  searchQuery = null,
  selectedDateKey = null,
) {
  const [pendingRes, countries, fallbackRate] = await Promise.all([
    supabase
      .from("user_reports")
      .select(
        "id, chat_id, full_name, report_number, digit_code, rate_earned, country_id, country_name, report_date, report_month, created_at",
      )
      .eq("status", "PENDING_26H")
      .order("id", { ascending: false })
      .limit(400),
    getAllCountries(false),
    getUserWorkRate(),
  ]);

  if (pendingRes.error) {
    return sendInstant(
      adminChatId,
      "❌ Pending তালিকা লোড করা যায়নি।",
      getKeyboardForChat(adminChatId),
    );
  }

  let pendingRows = pendingRes.data || [];
  const cleanQuery = searchQuery ? String(searchQuery).trim() : "";
  const cleanQueryDigits = normalizePhoneDigits(cleanQuery);

  const resolvePendingRowRate = (row) => {
    if (Number(row.rate_earned) > 0) {
      return Number(row.rate_earned);
    }
    let matchedCountry = null;
    if (row.country_id) {
      matchedCountry =
        countries.find((c) => Number(c.id) === Number(row.country_id)) || null;
    }
    if (!matchedCountry && row.country_name) {
      const cleanName = String(row.country_name).trim().toLowerCase();
      matchedCountry =
        countries.find(
          (c) =>
            String(c.country_name || "")
              .trim()
              .toLowerCase() === cleanName,
        ) || null;
    }
    if (!matchedCountry && row.report_number) {
      matchedCountry =
        detectCountryFromNumber(row.report_number, countries).country || null;
    }
    return getCountryRateForReport(matchedCountry, fallbackRate);
  };

  if (cleanQuery) {
    pendingRows = pendingRows.filter((row) => {
      const rawNum = String(row.report_number || "").toLowerCase();
      const numDigits = normalizePhoneDigits(row.report_number || "");
      const matchesRaw = rawNum.includes(cleanQuery.toLowerCase());
      const matchesDigits =
        cleanQueryDigits.length > 0 && numDigits.includes(cleanQueryDigits);
      return matchesRaw || matchesDigits;
    });
  } else if (!selectedDateKey) {
    if (pendingRows.length === 0) {
      return sendInstant(
        adminChatId,
        `⏳ *${toStylishTitle("All Pending Numbers")}*\n━━━━━━━━━━━━━━━━━━━━\n_বর্তমানে কোনো Pending নম্বর নেই।_`,
        {
          reply_markup: {
            inline_keyboard: [
              [
                {
                  text: "🔍 Search Frozen Num",
                  callback_data: "search_pending_num",
                },
              ],
            ],
          },
        },
      );
    }

    const byDateMap = new Map();
    let grandTotalCount = 0;
    let grandTotalRate = 0;

    for (const row of pendingRows) {
      const { dateKey } = resolveRowDateAndMonth(row);
      const rateVal = resolvePendingRowRate(row);
      if (!byDateMap.has(dateKey)) {
        byDateMap.set(dateKey, { dateKey, count: 0, totalRate: 0 });
      }
      const dEntry = byDateMap.get(dateKey);
      dEntry.count += 1;
      dEntry.totalRate = Number((dEntry.totalRate + rateVal).toFixed(4));
      grandTotalCount += 1;
      grandTotalRate = Number((grandTotalRate + rateVal).toFixed(4));
    }

    const sortedDates = Array.from(byDateMap.values()).sort((a, b) =>
      b.dateKey.localeCompare(a.dateKey),
    );

    let dateListText =
      `⏳ *${toStylishTitle("Pending Dates")}*\n` +
      `━━━━━━━━━━━━━━━━━━━━\n` +
      `• *Dates:* *${sortedDates.length}*  ·  *Total Pending:* *${grandTotalCount}*  ·  *Rate:* *${formatAmount(grandTotalRate)}*\n\n` +
      `_কোনো তারিখের Pending নম্বর দেখতে বা Success/Frozen করতে নিচের Date বাটনে চাপুন:_`;

    const dateButtons = sortedDates.map((d) => [
      {
        text: sanitizeButtonText(
          `📅 ${d.dateKey} (${d.count} nos · ${formatAmount(d.totalRate)})`,
        ),
        callback_data: `pend_date_${d.dateKey}`,
      },
    ]);

    dateButtons.push([
      { text: "🔍 Search Frozen Num", callback_data: "search_pending_num" },
      {
        text: "⚡ Success All Remaining",
        callback_data: "batch_ok_all_remaining",
      },
    ]);

    return sendInstant(adminChatId, dateListText, {
      reply_markup: { inline_keyboard: dateButtons.slice(0, 45) },
    });
  }

  if (selectedDateKey) {
    pendingRows = pendingRows.filter(
      (row) => resolveRowDateAndMonth(row).dateKey === selectedDateKey,
    );
  }

  if (pendingRows.length === 0) {
    return sendInstant(
      adminChatId,
      cleanQuery
        ? `🔍 *${toStylishTitle("Pending Search Result")}*\n━━━━━━━━━━━━━━━━━━━━\n📱 *Query:* \`${cleanQuery}\`\n_এই নম্বরের সাথে মিলে যাওয়া কোনো Pending অ্যাকাউন্ট পাওয়া যায়নি।_`
        : `📅 *${toStylishTitle(`Date: ${selectedDateKey}`)}*\n━━━━━━━━━━━━━━━━━━━━\n_এই তারিখে কোনো Pending নম্বর বাকি নেই।_`,
      {
        reply_markup: {
          inline_keyboard: [
            [{ text: "⬅️ Back to Dates", callback_data: "rep_all_pending" }],
            [
              {
                text: "🔍 Search Frozen Num",
                callback_data: "search_pending_num",
              },
            ],
          ],
        },
      },
    );
  }

  const grandTotalRate = pendingRows.reduce(
    (sum, r) => Number((sum + resolvePendingRowRate(r)).toFixed(4)),
    0,
  );

  const titleText = cleanQuery
    ? `🔍 Search: \`${cleanQuery}\` (${pendingRows.length})`
    : `Pending (${selectedDateKey}) · ${pendingRows.length}`;

  let outText =
    `⏳ *${toStylishTitle(titleText)}*\n` +
    `💵 *Total Rate:* *${formatAmount(grandTotalRate)}*\n` +
    `━━━━━━━━━━━━━━━━━━━━\n`;

  const inlineRows = [];
  if (selectedDateKey) {
    inlineRows.push([
      {
        text: sanitizeButtonText(`✅ Success (${selectedDateKey})`),
        callback_data: `batch_date_ok_${selectedDateKey}`,
      },
      {
        text: sanitizeButtonText(`🧊 Frozen (${selectedDateKey})`),
        callback_data: `batch_date_freeze_${selectedDateKey}`,
      },
    ]);
  }
  inlineRows.push([
    { text: "⬅️ Back to Dates", callback_data: "rep_all_pending" },
    { text: "🔍 Search Frozen Num", callback_data: "search_pending_num" },
  ]);

  const groupedByUser = new Map();
  for (const row of pendingRows) {
    const uid = Number(row.chat_id);
    if (!groupedByUser.has(uid)) {
      groupedByUser.set(uid, {
        uid,
        name: row.full_name || `User ${uid}`,
        rows: [],
        userTotalRate: 0,
      });
    }
    const grp = groupedByUser.get(uid);
    const rowRate = resolvePendingRowRate(row);
    grp.rows.push({ ...row, _rate: rowRate });
    grp.userTotalRate = Number((grp.userTotalRate + rowRate).toFixed(4));
  }

  let globalIdx = 0;
  for (const grp of groupedByUser.values()) {
    const safeName = escapeMarkdownText(grp.name);
    outText += `\n👤 *${safeName}* (\`${grp.uid}\`) · Pending: *${grp.rows.length}* · Rate: *${formatAmount(grp.userTotalRate)}*\n`;

    for (const row of grp.rows) {
      globalIdx += 1;
      const safeNum = escapeMarkdownText(row.report_number || "N/A");
      const safeDigit = escapeMarkdownText(row.digit_code || "-");
      const rateLabel = formatAmount(row._rate);
      outText += `  ${globalIdx}. 📱 \`${safeNum}\` · 🔢 \`${safeDigit}\` · 💵 *${rateLabel}*\n`;
    }

    const userBatchBtns = [];
    if (grp.rows.length >= 5) {
      userBatchBtns.push({
        text: sanitizeButtonText(
          `+5 Success (${String(grp.name).slice(0, 10)})`,
        ),
        callback_data: `batch_ok_${grp.uid}_5`,
      });
    }
    userBatchBtns.push({
      text: sanitizeButtonText(`All ${grp.rows.length} Success (${grp.uid})`),
      callback_data: `batch_ok_${grp.uid}_0`,
    });
    inlineRows.push(userBatchBtns);
  }

  const singleActionRows = pendingRows.slice(0, 12).map((row) => [
    {
      text: sanitizeButtonText(`#${row.id} (${row.report_number || "N/A"})`),
      callback_data: `manual_ok_${row.id}_${row.chat_id}`,
    },
    {
      text: sanitizeButtonText(`Frozen #${row.id}`),
      callback_data: `ask_freeze_${row.id}_${row.chat_id}`,
    },
  ]);
  inlineRows.push(...singleActionRows);

  if (outText.length > 3800) {
    outText = `${outText.slice(0, 3750).trim()}\n\n_...তালিকা দীর্ঘ হওয়ায় প্রথম অংশ প্রদর্শিত হয়েছে। নির্দিষ্ট নম্বর খুঁজে পেতে 🔍 Search Number ব্যবহার করুন।_`;
  }

  const replyMarkupObj = { inline_keyboard: inlineRows.slice(0, 45) };
  try {
    return await sendInstant(adminChatId, outText.trim(), {
      reply_markup: replyMarkupObj,
    });
  } catch (_) {
    return bot.sendMessage(adminChatId, outText.replace(/[*_`]/g, "").trim(), {
      reply_markup: replyMarkupObj,
    });
  }
}

function buildNotWithdrawnReportPayload(rows, countries, fallbackRate) {
  const getRowRate = (r) => {
    if (Number(r.rate_earned) > 0) return Number(r.rate_earned);
    let matchedCountry = null;
    if (r.country_id) {
      matchedCountry =
        countries.find((c) => Number(c.id) === Number(r.country_id)) || null;
    }
    if (!matchedCountry && r.country_name) {
      const cleanName = String(r.country_name).trim().toLowerCase();
      matchedCountry =
        countries.find(
          (c) =>
            String(c.country_name || "")
              .trim()
              .toLowerCase() === cleanName,
        ) || null;
    }
    if (!matchedCountry && r.report_number) {
      matchedCountry =
        detectCountryFromNumber(r.report_number, countries).country || null;
    }
    return getCountryRateForReport(matchedCountry, fallbackRate);
  };

  const groupedByUser = new Map();
  let grandTotalAmount = 0;

  for (const r of rows) {
    const uid = Number(r.chat_id);
    if (!groupedByUser.has(uid)) {
      groupedByUser.set(uid, {
        uid,
        name: r.full_name || `User ${uid}`,
        items: [],
        userTotalAmount: 0,
      });
    }
    const grp = groupedByUser.get(uid);
    const rateVal = getRowRate(r);
    grp.items.push({ ...r, _rate: rateVal });
    grp.userTotalAmount = Number((grp.userTotalAmount + rateVal).toFixed(4));
    grandTotalAmount = Number((grandTotalAmount + rateVal).toFixed(4));
  }

  const sortedUsers = Array.from(groupedByUser.values()).sort(
    (a, b) => b.items.length - a.items.length,
  );

  const timeInfo = getDhakaTimeInfo();
  let txtContent =
    `NOT WITHDRAWN NUMBERS REPORT\n` +
    `Generated (Asia/Dhaka): ${timeInfo.fullDateTime}\n` +
    `Users: ${sortedUsers.length} | Total Numbers: ${rows.length} | Total Amount: ${formatAmount(grandTotalAmount)}\n` +
    `==================================================\n\n`;

  let idx = 0;
  for (const grp of sortedUsers) {
    txtContent += `User: ${grp.name} (ID: ${grp.uid}) | Nos: ${grp.items.length} | Total: ${formatAmount(grp.userTotalAmount)}\n`;
    for (const item of grp.items) {
      idx += 1;
      txtContent += `  ${idx}. ${item.report_number || "N/A"} | Digit: ${item.digit_code || "-"} | Rate: ${formatAmount(item._rate)} | Date: ${item.report_date || "-"}\n`;
    }
    txtContent += `\n`;
  }

  return {
    sortedUsers,
    grandTotalAmount,
    txtContent: txtContent.trim(),
    fileName: `not_withdrawn_numbers_${timeInfo.reportDate}.txt`,
  };
}

async function sendNotWithdrawnNumbersList(adminChatId) {
  const [reportsRes, countries, fallbackRate] = await Promise.all([
    supabase
      .from("user_reports")
      .select(
        "id, chat_id, full_name, report_number, digit_code, rate_earned, country_id, country_name, report_date, withdrawal_id",
      )
      .eq("status", "DIGIT_SUCCESS")
      .is("withdrawal_id", null)
      .order("id", { ascending: false })
      .limit(400),
    getAllCountries(false),
    getUserWorkRate(),
  ]);

  if (reportsRes.error) {
    return sendInstant(
      adminChatId,
      "❌ Not Withdrawn নম্বর তালিকা লোড করা যায়নি।",
      getKeyboardForChat(adminChatId),
    );
  }

  const rows = (reportsRes.data || []).filter(
    (r) => Number(r.chat_id) !== Number(ADMIN_ID),
  );

  if (rows.length === 0) {
    return sendInstant(
      adminChatId,
      `🔢 *${toStylishTitle("Not Withdrawn Numbers")}*\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `_বর্তমানে এমন কোনো ইউজার বা নম্বর নেই যার উইথড্র বাকি আছে।_`,
      getKeyboardForChat(adminChatId),
    );
  }

  const { sortedUsers, grandTotalAmount } = buildNotWithdrawnReportPayload(
    rows,
    countries,
    fallbackRate,
  );

  let outText =
    `🔢 *${toStylishTitle("Not Withdrawn Numbers")}*\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `• *Users:* *${sortedUsers.length}*  ·  *Total Nos:* *${rows.length}*\n` +
    `• *Total Unwithdrawn Amount:* *${formatAmount(grandTotalAmount)}*\n`;

  const actionRows = [
    [
      {
        text: `📥 Download Not Withdrawn (${rows.length} nos)`,
        callback_data: "adm_dl_not_withdrawn",
      },
    ],
  ];
  let globalIdx = 0;

  for (const grp of sortedUsers) {
    const safeName = escapeMarkdownText(grp.name);
    outText += `\n👤 *${safeName}* (\`${grp.uid}\`) · *${grp.items.length} nos* · *${formatAmount(grp.userTotalAmount)}*\n`;

    for (const item of grp.items) {
      globalIdx += 1;
      const safeNum = escapeMarkdownText(item.report_number || "N/A");
      const safeDigit = escapeMarkdownText(item.digit_code || "-");
      const safeDate = escapeMarkdownText(item.report_date || "");
      const datePart = safeDate ? ` · _${safeDate}_` : "";
      outText += `  ${globalIdx}. 📱 \`${safeNum}\` · 🔢 \`${safeDigit}\` · 💵 *${formatAmount(item._rate)}*${datePart}\n`;
    }

    actionRows.push([
      {
        text: sanitizeButtonText(
          `👤 ${grp.name} (${grp.items.length} nos · ${formatAmount(grp.userTotalAmount)})`,
        ),
        callback_data: `usr_view_${grp.uid}`,
      },
    ]);
  }

  if (outText.length > 3800) {
    outText = `${outText.slice(0, 3750).trim()}\n\n_...তালিকা দীর্ঘ হওয়ায় প্রথম অংশ প্রদর্শিত হয়েছে। সম্পূর্ণ লিস্ট পেতে উপরের Download বাটনে চাপুন।_`;
  }

  const replyMarkup = { inline_keyboard: actionRows.slice(0, 45) };

  try {
    return await sendInstant(adminChatId, outText.trim(), {
      reply_markup: replyMarkup,
    });
  } catch (_) {
    return bot.sendMessage(adminChatId, outText.replace(/[*_`]/g, "").trim(), {
      reply_markup: replyMarkup,
    });
  }
}

async function sendNotWithdrawnNumbersFile(adminChatId) {
  const [reportsRes, countries, fallbackRate] = await Promise.all([
    supabase
      .from("user_reports")
      .select(
        "id, chat_id, full_name, report_number, digit_code, rate_earned, country_id, country_name, report_date, withdrawal_id",
      )
      .eq("status", "DIGIT_SUCCESS")
      .is("withdrawal_id", null)
      .order("id", { ascending: false })
      .limit(1000),
    getAllCountries(false),
    getUserWorkRate(),
  ]);

  if (reportsRes.error) {
    return sendInstant(
      adminChatId,
      "❌ Not Withdrawn ফাইল তৈরি করা যায়নি।",
      getKeyboardForChat(adminChatId),
    );
  }

  const rows = (reportsRes.data || []).filter(
    (r) => Number(r.chat_id) !== Number(ADMIN_ID),
  );

  if (rows.length === 0) {
    return sendInstant(
      adminChatId,
      "ℹ️ ডাউনলোড করার মতো কোনো Not Withdrawn নম্বর নেই।",
      getKeyboardForChat(adminChatId),
    );
  }

  const { sortedUsers, grandTotalAmount, txtContent, fileName } =
    buildNotWithdrawnReportPayload(rows, countries, fallbackRate);

  return bot.sendDocument(
    adminChatId,
    Buffer.from(txtContent, "utf8"),
    {
      caption:
        `📥 *${toStylishTitle("Not Withdrawn Numbers File")}*\n` +
        `• *Users:* *${sortedUsers.length}* · *Nos:* *${rows.length}* · *Amount:* *${formatAmount(grandTotalAmount)}*`,
      parse_mode: "Markdown",
    },
    {
      filename: fileName,
      contentType: "text/plain",
    },
  );
}

async function sendFreezeConfirmationPrompt(
  adminChatId,
  reportId,
  targetUserId,
  editMessageId = null,
) {
  const report = await getReportById(reportId);
  if (!report) {
    return sendInstant(
      adminChatId,
      "❌ রিপোর্টটি খুঁজে পাওয়া যায়নি।",
      getKeyboardForChat(adminChatId),
    );
  }

  if (report.status === "FROZEN") {
    return sendInstant(
      adminChatId,
      `🧊 নম্বর \`${report.report_number || "N/A"}\` ইতিমধ্যেই *FROZEN* অবস্থায় আছে।`,
      getKeyboardForChat(adminChatId),
    );
  }

  const numVal = report.report_number || "N/A";
  const digVal = report.digit_code || "-";
  const uName = report.full_name || `User ${targetUserId}`;

  const confirmText =
    `⚠️ *${toStylishTitle("Confirm Freeze Action")}*\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `আপনি কি সত্যিই এই নম্বরটি *FROZEN* করতে চান?\n\n` +
    `🆔 *Report ID:* \`${reportId}\`\n` +
    `👤 *User:* *${escapeMarkdownText(uName)}* (\`${targetUserId}\`)\n` +
    `📱 *Number:* \`${numVal}\`\n` +
    `🔢 *Digit:* \`${digVal}\``;

  const confirmKeyboard = {
    reply_markup: {
      inline_keyboard: [
        [
          {
            text: "⚠️ Confirm Frozen",
            callback_data: `freeze_26h_${reportId}_${targetUserId}`,
          },
          {
            text: "❌ Cancel",
            callback_data: `cancel_freeze_${reportId}_${targetUserId}`,
          },
        ],
      ],
    },
  };

  if (editMessageId) {
    return bot
      .editMessageText(confirmText, {
        chat_id: adminChatId,
        message_id: editMessageId,
        parse_mode: "Markdown",
        ...confirmKeyboard,
      })
      .catch(() => sendInstant(adminChatId, confirmText, confirmKeyboard));
  }

  return sendInstant(adminChatId, confirmText, confirmKeyboard);
}

async function executeBroadcastPayload(adminChatId, msg) {
  const isForwarded = Boolean(
    msg.forward_date || msg.forward_from || msg.forward_from_chat,
  );
  const hasPhoto = Array.isArray(msg.photo) && msg.photo.length > 0;
  const rawText = String(msg.text || msg.caption || "").trim();

  if (!isForwarded && !hasPhoto && !rawText) {
    return sendInstant(
      adminChatId,
      "❌ অনুগ্রহ করে পাঠানোর জন্য একটি মেসেজ, ছবিসহ ক্যাপশন অথবা ফরোয়ার্ড করা মেসেজ দিন।",
      getKeyboardForChat(adminChatId),
    );
  }

  const { data: allUsers, error } = await supabase
    .from("name_verifications")
    .select("chat_id");

  if (error) {
    return sendInstant(
      adminChatId,
      "❌ ইউজার তালিকা লোড করা যায়নি।",
      getKeyboardForChat(adminChatId),
    );
  }

  const uniqueChatIds = Array.from(
    new Set(
      (allUsers || [])
        .map((u) => Number(u.chat_id))
        .filter((id) => !isNaN(id) && id > 0 && id !== Number(adminChatId)),
    ),
  );

  if (uniqueChatIds.length === 0) {
    return sendInstant(
      adminChatId,
      `📣 *${toStylishTitle("Broadcast Report")}*\n━━━━━━━━━━━━━━━━━━━━\n_বর্তমানে ব্রডকাস্ট পাঠানোর মতো কোনো ইউজার পাওয়া যায়নি।_`,
      getKeyboardForChat(adminChatId),
    );
  }

  const timeInfo = getDhakaTimeInfo();
  const modeLabel = isForwarded
    ? "Forwarded Message"
    : hasPhoto
      ? "Photo + Caption"
      : "Text Message";

  const statusMsg = await sendInstant(
    adminChatId,
    `📣 *${toStylishTitle("Broadcasting")}* (${uniqueChatIds.length} users)...`,
  );

  const safeBroadcastText = escapeUnderscoresForMarkdown(rawText);
  const bestPhotoFileId = hasPhoto
    ? msg.photo[msg.photo.length - 1].file_id
    : null;
  const formattedTextCard =
    `📢 *${toStylishTitle("Official Announcement")}*\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `${safeBroadcastText}\n\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `🕒 _${timeInfo.fullDateTime}_`;

  const formattedPhotoCaption = safeBroadcastText
    ? `📢 *${toStylishTitle("Official Announcement")}*\n━━━━━━━━━━━━━━━━━━━━\n${safeBroadcastText}\n\n🕒 _${timeInfo.fullDateTime}_`
    : `📢 *${toStylishTitle("Official Announcement")}*\n━━━━━━━━━━━━━━━━━━━━\n🕒 _${timeInfo.fullDateTime}_`;

  let deliveredCount = 0;
  let failedCount = 0;

  const CONCURRENCY = 15;
  for (let i = 0; i < uniqueChatIds.length; i += CONCURRENCY) {
    const chunk = uniqueChatIds.slice(i, i + CONCURRENCY);
    const chunkResults = await Promise.all(
      chunk.map(async (uid) => {
        try {
          if (isForwarded) {
            await bot.forwardMessage(uid, adminChatId, msg.message_id);
          } else if (hasPhoto) {
            await bot.sendPhoto(uid, bestPhotoFileId, {
              caption: formattedPhotoCaption,
              parse_mode: "Markdown",
              ...getKeyboardForChat(uid),
            });
          } else {
            await bot.sendMessage(uid, formattedTextCard, {
              parse_mode: "Markdown",
              ...getKeyboardForChat(uid),
            });
          }
          return true;
        } catch (_) {
          if (isForwarded) {
            try {
              await bot.copyMessage(uid, adminChatId, msg.message_id);
              return true;
            } catch (__) {
              return false;
            }
          }
          return false;
        }
      }),
    );

    for (const ok of chunkResults) {
      if (ok) deliveredCount += 1;
      else failedCount += 1;
    }
  }

  const safePreviewText = isForwarded
    ? "[Forwarded Message]"
    : safeBroadcastText
      ? `${safeBroadcastText.slice(0, 700)}${safeBroadcastText.length > 700 ? "..." : ""}`
      : "[Photo Only]";

  const reportText =
    `📣 *${toStylishTitle("Broadcast Delivery Report")}*\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `• *Type:* *${modeLabel}*\n` +
    `• *Total Recipients:* *${uniqueChatIds.length}*\n` +
    `• *✅ Delivered To:* *${deliveredCount}* users\n` +
    `• *❌ Failed / Inactive:* *${failedCount}* users\n` +
    `• *🕒 Sent At:* _${timeInfo.fullDateTime}_\n\n` +
    `📝 *${toStylishTitle("Message Preview")}*\n` +
    `${safePreviewText}`;

  try {
    await bot.editMessageText(reportText, {
      chat_id: adminChatId,
      message_id: statusMsg.message_id,
      parse_mode: "Markdown",
      ...getKeyboardForChat(adminChatId),
    });
  } catch (_) {
    await sendInstant(adminChatId, reportText, getKeyboardForChat(adminChatId));
  }
}

async function promptBroadcastInput(adminChatId) {
  await upsertUserState(adminChatId, {
    step: "ADMIN_AWAITING_BROADCAST_MSG",
  });

  return sendInstant(
    adminChatId,
    `📣 *${toStylishTitle("Broadcast Center")}*\n` +
      `━━━━━━━━━━━━━━━━━━━━\n` +
      `সব ইউজারের বটে পাঠানোর জন্য:\n` +
      `• *Text* লিখে পাঠাতে পারেন\n` +
      `• *Photo + Caption* পাঠাতে পারেন\n` +
      `• অথবা যেকোনো মেসেজ *Forward* করে পাঠাতে পারেন\n\n` +
      `_পাঠানো শেষে কতজন ইউজারের কাছে মেসেজ পৌঁছেছে তার রিপোর্ট পাবেন।_`,
    getKeyboardForChat(adminChatId),
  );
}

function formatGoodAndBadReports(
  rows,
  title,
  withdrawalMap = {},
  holdHours = DEFAULT_HOLD_HOURS,
  isAdminView = false,
) {
  const goodRows = [];
  const pending26hRows = [];
  const frozenRows = [];
  let badCount = 0;
  const nowMs = Date.now();

  for (const row of rows || []) {
    if (row.status === "DIGIT_SUCCESS") {
      goodRows.push(row);
    } else if (row.status === "PENDING_26H") {
      pending26hRows.push(row);
    } else if (row.status === "FROZEN") {
      frozenRows.push(row);
    } else if (
      row.status === "NUMBER_REJECTED" ||
      row.status === "DIGIT_REJECTED"
    ) {
      badCount += 1;
    }
  }

  const goodCount = goodRows.length;
  const pending26hCount = pending26hRows.length;
  const frozenCount = frozenRows.length;
  const header =
    `📊 *${toStylishTitle(title)}*\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `✅ *Success:* *${goodCount}*  |  ⏳ *${formatNumberValue(holdHours)}h Pending:* *${pending26hCount}*  |  🧊 *Frozen:* *${frozenCount}*  |  ❌ *Bad:* *${badCount}*\n`;

  let output = header;
  const freezeButtons = [];

  if (pending26hRows.length > 0) {
    output += `\n⏳ *${toStylishTitle(`${formatNumberValue(holdHours)}h Pending Numbers`)}* (${pending26hRows.length})\n`;
    pending26hRows.forEach((pRow, idx) => {
      const remStr = formatRemainingDuration(
        getHoldExpiryMs(pRow, holdHours) - nowMs,
      );
      output += `  ${idx + 1}. 📱 \`${pRow.report_number || "N/A"}\` · 🔢 \`${pRow.digit_code || "-"}\` · 🕒 *${remStr}*\n`;
      if (isAdminView) {
        freezeButtons.push([
          {
            text: `✅ Success #${pRow.id} (${pRow.report_number || "N/A"})`,
            callback_data: `manual_ok_${pRow.id}_${pRow.chat_id}`,
          },
          {
            text: `🧊 Frozen #${pRow.id}`,
            callback_data: `ask_freeze_${pRow.id}_${pRow.chat_id}`,
          },
        ]);
      }
    });
  }

  if (frozenRows.length > 0) {
    output += `\n🧊 *${toStylishTitle("Frozen Numbers")}* (${frozenRows.length})\n`;
    frozenRows.forEach((fRow, idx) => {
      output += `  ${idx + 1}. 📱 \`${fRow.report_number || "N/A"}\` · 🔢 \`${fRow.digit_code || "-"}\`\n`;
    });
  }

  if (goodRows.length === 0) {
    if (pending26hRows.length === 0 && frozenRows.length === 0) {
      return {
        text: `${header}\n_এই সময়কালের জন্য কোনো সফল বা পেন্ডিং রিপোর্ট পাওয়া যায়নি।_`,
        keyboard: null,
      };
    }
    return {
      text: output.trim(),
      keyboard:
        freezeButtons.length > 0
          ? { reply_markup: { inline_keyboard: freezeButtons } }
          : null,
    };
  }

  const groupedByDate = {};
  for (const row of goodRows) {
    const { dateKey } = resolveRowDateAndMonth(row);
    if (!groupedByDate[dateKey]) {
      groupedByDate[dateKey] = [];
    }
    groupedByDate[dateKey].push(row);
  }

  const sortedDates = Object.keys(groupedByDate).sort((a, b) =>
    b.localeCompare(a),
  );

  for (const dateKey of sortedDates) {
    const dayRows = groupedByDate[dateKey];
    let dateWithdrawTag = "";

    const dayWithStatuses = dayRows
      .map((r) => (r.withdrawal_id ? withdrawalMap[r.withdrawal_id] : null))
      .filter(Boolean);

    if (dayWithStatuses.includes("SUCCESS")) {
      dateWithdrawTag = " · *Withdraw Completed*";
    } else if (dayWithStatuses.includes("PENDING")) {
      dateWithdrawTag = " · *Withdraw Processing*";
    }

    output += `\n📅 *Date: ${dateKey}* (${dayRows.length})${dateWithdrawTag}\n`;
    dayRows.forEach((item, idx) => {
      const num = item.report_number || "N/A";
      const dig = item.digit_code || "-";
      const tm = item.created_at_dhaka
        ? ` · 🕒 _${item.created_at_dhaka}_`
        : "";
      output += `  ${idx + 1}. 📱 \`${num}\` · 🔢 \`${dig}\`${tm}\n`;
    });
  }

  return {
    text: output.trim(),
    keyboard:
      freezeButtons.length > 0
        ? { reply_markup: { inline_keyboard: freezeButtons } }
        : null,
  };
}

function formatAllUsersPeriodReport(
  allReports,
  allUsersMap,
  periodType,
  timeInfo,
  holdHours,
) {
  let filtered = allReports || [];
  let periodLabel = "Lifetime All Users Report";

  if (periodType === "daily") {
    filtered = filtered.filter(
      (r) => resolveRowDateAndMonth(r).dateKey === timeInfo.reportDate,
    );
    periodLabel = `Daily All Report (${timeInfo.reportDate})`;
  } else if (periodType === "monthly") {
    filtered = filtered.filter(
      (r) => resolveRowDateAndMonth(r).monthKey === timeInfo.reportMonth,
    );
    periodLabel = `Monthly All Report (${timeInfo.reportMonth})`;
  } else {
    periodLabel = "Lifetime All Users Report";
  }

  let totalSuccess = 0;
  let totalPending = 0;
  let totalFrozen = 0;
  let totalBad = 0;
  const perUserStats = {};

  for (const row of filtered) {
    const uid = Number(row.chat_id);
    if (!perUserStats[uid]) {
      perUserStats[uid] = {
        chatId: uid,
        name: row.full_name || allUsersMap[uid] || `User ${uid}`,
        success: 0,
        pending: 0,
        frozen: 0,
        bad: 0,
        total: 0,
      };
    }

    perUserStats[uid].total += 1;

    if (row.status === "DIGIT_SUCCESS") {
      totalSuccess += 1;
      perUserStats[uid].success += 1;
    } else if (row.status === "PENDING_26H") {
      totalPending += 1;
      perUserStats[uid].pending += 1;
    } else if (row.status === "FROZEN") {
      totalFrozen += 1;
      perUserStats[uid].frozen += 1;
    } else if (
      row.status === "NUMBER_REJECTED" ||
      row.status === "DIGIT_REJECTED"
    ) {
      totalBad += 1;
      perUserStats[uid].bad += 1;
    }
  }

  const userList = Object.values(perUserStats).sort((a, b) => {
    if (b.success !== a.success) return b.success - a.success;
    return b.total - a.total;
  });

  let textOut =
    `📈 *${toStylishTitle(periodLabel)}*\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `• *Active Users:* *${userList.length}*\n` +
    `• *Total Submits:* *${filtered.length}*\n` +
    `• *✅ Success:* *${totalSuccess}*  ·  *⏳ ${formatNumberValue(holdHours)}h Pending:* *${totalPending}*  ·  *🧊 Frozen:* *${totalFrozen}*  ·  *❌ Bad:* *${totalBad}*\n`;

  if (userList.length === 0) {
    return `${textOut}\n_এই সময়কালের জন্য কোনো ইউজার রিপোর্ট পাওয়া যায়নি।_`;
  }

  textOut += `\n👤 *${toStylishTitle("User Breakdown")}*\n`;
  userList.forEach((u, idx) => {
    textOut +=
      `${idx + 1}. *${escapeMarkdownText(u.name)}* (\`${u.chatId}\`)\n` +
      `    ✅ *${u.success}*  ·  ⏳ *${u.pending}*  ·  🧊 *${u.frozen}*  ·  ❌ *${u.bad}*  ·  📝 *${u.total}*\n`;
  });

  if (textOut.length > 3800) {
    return `${textOut.slice(0, 3750).trim()}\n\n_...তালিকা দীর্ঘ হওয়ায় প্রথম অংশ প্রদর্শিত হয়েছে।_`;
  }

  return textOut.trim();
}

async function sendAllUserReportMenu(adminChatId) {
  const timeInfo = getDhakaTimeInfo();
  return sendInstant(
    adminChatId,
    `📈 *${toStylishTitle("All User Report")}*\n` +
      `━━━━━━━━━━━━━━━━━━━━\n` +
      `_সকল ইউজারের রিপোর্ট দেখার জন্য সময়কাল নির্বাচন করুন:_`,
    {
      reply_markup: {
        inline_keyboard: [
          [
            {
              text: `📅 Daily (${timeInfo.reportDate})`,
              callback_data: "allrep_daily",
            },
            {
              text: `🗓️ Monthly (${timeInfo.reportMonth})`,
              callback_data: "allrep_monthly",
            },
          ],
          [
            {
              text: "♾️ Lifetime All Report",
              callback_data: "allrep_lifetime",
            },
          ],
        ],
      },
    },
  );
}

async function sendAllVerifiedUsersList(adminChatId) {
  const { data: rows, error } = await supabase
    .from("name_verifications")
    .select("chat_id, full_name, success_count")
    .eq("step", "VERIFIED")
    .order("updated_at", { ascending: false })
    .limit(100);

  if (error) {
    return sendInstant(
      adminChatId,
      "❌ Verified users তালিকা লোড করা যায়নি।",
      getKeyboardForChat(adminChatId),
    );
  }

  const verifiedUsers = (rows || []).filter(
    (u) => Number(u.chat_id) !== Number(ADMIN_ID),
  );

  if (verifiedUsers.length === 0) {
    return sendInstant(
      adminChatId,
      `👥 *${toStylishTitle("All Verified Users")}*\n━━━━━━━━━━━━━━━━━━━━\n_বর্তমানে কোনো Verified ইউজার তালিকাভুক্ত নেই।_`,
      getKeyboardForChat(adminChatId),
    );
  }

  let listText = `👥 *${toStylishTitle("All Verified Users")}* (${verifiedUsers.length})\n━━━━━━━━━━━━━━━━━━━━\n\n`;
  const viewKeyboardRows = [];

  verifiedUsers.forEach((u, index) => {
    const nameDisplay = u.full_name || `User ${u.chat_id}`;
    const successVal = Number(u.success_count || 0);
    listText += `${index + 1}. 👤 *${escapeMarkdownText(nameDisplay)}* · ID: \`${u.chat_id}\` · 🏆 *${successVal}*\n`;

    viewKeyboardRows.push([
      {
        text: `👁️ View ${nameDisplay} (${u.chat_id})`,
        callback_data: `usr_view_${u.chat_id}`,
      },
    ]);
  });

  return sendInstant(adminChatId, listText.trim(), {
    reply_markup: { inline_keyboard: viewKeyboardRows },
  });
}

async function sendUserInfoCard(
  adminChatId,
  targetUserId,
  editMessageId = null,
) {
  const parsedId = Number(String(targetUserId).trim());
  if (!parsedId || isNaN(parsedId)) {
    return sendInstant(
      adminChatId,
      "❌ অনুগ্রহ করে সঠিক সংখ্যায় User ID প্রদান করুন।",
      getKeyboardForChat(adminChatId),
    );
  }

  const [
    userState,
    holdHours,
    pending26h,
    walletSummary,
    reportsRes,
    withdrawsRes,
  ] = await Promise.all([
    getUserState(parsedId, false),
    getHoldHours(),
    getPending26hInfo(parsedId),
    getUserWalletSummary(parsedId),
    supabase
      .from("user_reports")
      .select(
        "id, status, hold_expires_at, review_expires_at, digit_verified_at, created_at",
      )
      .eq("chat_id", parsedId),
    supabase
      .from("withdrawals")
      .select("id, username, amount, status")
      .eq("chat_id", parsedId),
  ]);

  const availCount = walletSummary.availCount;
  const balance = walletSummary.walletBalance;
  const userReports = reportsRes.data || [];
  const userWithdraws = withdrawsRes.data || [];

  const totalReports = userReports.length;
  const totalSuccessReports = userReports.filter(
    (r) => r.status === "DIGIT_SUCCESS",
  ).length;
  const totalFrozenReports = userReports.filter(
    (r) => r.status === "FROZEN",
  ).length;
  const totalRejectedReports = userReports.filter(
    (r) => r.status === "NUMBER_REJECTED" || r.status === "DIGIT_REJECTED",
  ).length;

  const pendingStatuses = new Set(["PENDING_26H", "PENDING", "DIGIT_RECEIVED"]);
  const pendingRowsFromAll = userReports.filter((r) =>
    pendingStatuses.has(r.status),
  );
  const nowMs = Date.now();
  let computedMaxRemMs = pending26h.maxRemainingMs;
  for (const r of pendingRowsFromAll) {
    const rem = Math.max(0, getHoldExpiryMs(r, holdHours) - nowMs);
    if (rem > computedMaxRemMs) computedMaxRemMs = rem;
  }
  const effectivePendingCount = Math.max(
    pending26h.count,
    pendingRowsFromAll.length,
  );
  const effectiveRemainingText =
    effectivePendingCount > 0
      ? formatRemainingDuration(computedMaxRemMs)
      : "0h 0m";

  const totalWithdrawCount = userWithdraws.length;
  const totalPaidAmount = userWithdraws
    .filter((w) => w.status === "SUCCESS")
    .reduce((sum, w) => sum + (Number(w.amount) || 0), 0);

  const statusText =
    userState?.step === "VERIFIED"
      ? "✅ VERIFIED"
      : userState?.step || "UNKNOWN";
  const userName = userState?.full_name || "Unknown / Not Registered";
  const rawUsername = String(
    userState?.username ||
      userWithdraws.find((w) => w.username && w.username !== "Not set")
        ?.username ||
      "",
  ).trim();
  const usernameDisplay = rawUsername
    ? rawUsername.startsWith("@")
      ? rawUsername
      : `@${rawUsername}`
    : "Not set";
  const cycleSuccess = Number(userState?.success_count || 0);

  const infoText =
    `👤 *${toStylishTitle("User Information")}*\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `• *Name:* *${escapeMarkdownText(userName)}*\n` +
    `• *Username:* ${escapeMarkdownText(usernameDisplay)}\n` +
    `• *User ID:* \`${parsedId}\`\n` +
    `• *Status:* *${statusText}*\n\n` +
    `📈 *${toStylishTitle("Counts & Balance")}*\n` +
    `• *Active Success:* *${cycleSuccess}*\n` +
    `• *${formatNumberValue(holdHours)}h Pending:* *${effectivePendingCount}* (*${effectiveRemainingText}*)\n` +
    `• *Frozen:* *${totalFrozenReports}*\n` +
    `• *Available Count:* *${availCount}*\n` +
    `• *Balance:* *${formatAmount(balance)}*\n\n` +
    `📋 *${toStylishTitle("Activity Summary")}*\n` +
    `• *Submitted:* *${totalReports}* (✅ ${totalSuccessReports} · 🧊 ${totalFrozenReports} · ❌ ${totalRejectedReports})\n` +
    `• *Withdraws:* *${totalWithdrawCount}* (💰 Paid: *${formatAmount(totalPaidAmount)}*)\n` +
    `• *Last Payment:* _${escapeMarkdownText(userState?.last_payment_status || "No payment yet")}_`;

  const actionButtons = {
    reply_markup: {
      inline_keyboard: [
        [
          { text: "👥 All Verified Users", callback_data: "adm_all_users" },
          { text: "🔍 Check Another ID", callback_data: "adm_user_info" },
        ],
      ],
    },
  };

  if (editMessageId) {
    return bot.editMessageText(infoText, {
      chat_id: adminChatId,
      message_id: editMessageId,
      parse_mode: "Markdown",
      ...actionButtons,
    });
  }

  return sendInstant(adminChatId, infoText, actionButtons);
}

async function sendUserBalancesBreakdown(adminChatId) {
  const [usersRes, reportsRes, withdrawsRes, countries, fallbackRate] =
    await Promise.all([
      supabase
        .from("name_verifications")
        .select(
          "chat_id, full_name, wallet_balance, withdrawable_count, new_balance",
        ),
      supabase
        .from("user_reports")
        .select(
          "id, chat_id, full_name, status, rate_earned, country_id, report_number, withdrawal_id",
        ),
      supabase.from("withdrawals").select("id, status"),
      getAllCountries(false),
      getUserWorkRate(),
    ]);

  if (usersRes.error || reportsRes.error) {
    return sendInstant(
      adminChatId,
      "❌ ইউজার ব্যালেন্স লিস্ট লোড করা যায়নি।",
      getKeyboardForChat(adminChatId),
    );
  }

  const withdrawalStatusMap = new Map();
  for (const w of withdrawsRes.data || []) {
    withdrawalStatusMap.set(Number(w.id), w.status);
  }

  const getRowAmount = (r) => {
    if (Number(r.rate_earned) > 0) return Number(r.rate_earned);
    const matchedCountry =
      countries.find((c) => Number(c.id) === Number(r.country_id)) ||
      detectCountryFromNumber(r.report_number, countries).country;
    return getCountryRateForReport(matchedCountry, fallbackRate);
  };

  const userMap = new Map();

  for (const u of usersRes.data || []) {
    const uid = Number(u.chat_id);
    if (!uid || uid === Number(ADMIN_ID)) continue;
    userMap.set(uid, {
      uid,
      name: u.full_name || `User ${uid}`,
      availCount: Number(u.withdrawable_count) || 0,
      walletBalance: Number(u.wallet_balance) || 0,
      pendingCount: 0,
      pendingBalance: 0,
      computedUnwithdrawnDollar: 0,
      computedUnwithdrawnCount: 0,
      fallbackNewBalance: Number(u.new_balance) || 0,
    });
  }

  for (const r of reportsRes.data || []) {
    const uid = Number(r.chat_id);
    if (!uid || uid === Number(ADMIN_ID)) continue;
    if (!userMap.has(uid)) {
      userMap.set(uid, {
        uid,
        name: r.full_name || `User ${uid}`,
        availCount: 0,
        walletBalance: 0,
        pendingCount: 0,
        pendingBalance: 0,
        computedUnwithdrawnDollar: 0,
        computedUnwithdrawnCount: 0,
        fallbackNewBalance: 0,
      });
    }

    const entry = userMap.get(uid);
    if (r.full_name && (!entry.name || entry.name.startsWith("User "))) {
      entry.name = r.full_name;
    }

    if (r.status === "DIGIT_SUCCESS") {
      const wdId = r.withdrawal_id ? Number(r.withdrawal_id) : null;
      const wdStatus = wdId ? withdrawalStatusMap.get(wdId) : null;
      if (!wdId || wdStatus === "REJECTED") {
        entry.computedUnwithdrawnCount += 1;
        entry.computedUnwithdrawnDollar = Number(
          (entry.computedUnwithdrawnDollar + getRowAmount(r)).toFixed(4),
        );
      }
    } else if (r.status === "PENDING_26H") {
      entry.pendingCount += 1;
      entry.pendingBalance = Number(
        (entry.pendingBalance + getRowAmount(r)).toFixed(4),
      );
    }
  }

  const activeOwedUsers = [];
  let grandWalletTotal = 0;
  let grandPendingTotal = 0;
  let grandTotalOwed = 0;

  for (const entry of userMap.values()) {
    const finalAvailCount = Math.max(
      entry.availCount,
      entry.computedUnwithdrawnCount,
    );
    const finalWalletBalance =
      finalAvailCount <= 0
        ? 0
        : entry.walletBalance > 0
          ? Number(
              Math.max(
                entry.walletBalance,
                entry.computedUnwithdrawnDollar,
              ).toFixed(4),
            )
          : Number(entry.computedUnwithdrawnDollar.toFixed(4));

    const finalPendingBalance =
      entry.pendingCount > 0
        ? Number(entry.pendingBalance.toFixed(4))
        : Number(entry.fallbackNewBalance.toFixed(4));

    const userTotalDue = Number(
      (finalWalletBalance + finalPendingBalance).toFixed(4),
    );

    if (userTotalDue > 0 || finalAvailCount > 0 || entry.pendingCount > 0) {
      grandWalletTotal = Number(
        (grandWalletTotal + finalWalletBalance).toFixed(4),
      );
      grandPendingTotal = Number(
        (grandPendingTotal + finalPendingBalance).toFixed(4),
      );
      grandTotalOwed = Number((grandTotalOwed + userTotalDue).toFixed(4));

      activeOwedUsers.push({
        ...entry,
        finalAvailCount,
        finalWalletBalance,
        finalPendingBalance,
        userTotalDue,
      });
    }
  }

  activeOwedUsers.sort((a, b) => b.userTotalDue - a.userTotalDue);

  if (activeOwedUsers.length === 0) {
    return sendInstant(
      adminChatId,
      `💵 *${toStylishTitle("User Balances")}*\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `বর্তমানে কোনো ইউজারের কাছে কোনো ডলার পাওনা নেই (*$0*)।`,
      getKeyboardForChat(adminChatId),
    );
  }

  let outText =
    `💵 *${toStylishTitle("User Balances")}* (${activeOwedUsers.length})\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `• *Total Payable:* *${formatAmount(grandTotalOwed)}*\n` +
    `• *Wallet:* *${formatAmount(grandWalletTotal)}*  ·  *Pending:* *${formatAmount(grandPendingTotal)}*\n` +
    `━━━━━━━━━━━━━━━━━━━━\n`;

  const actionRows = [];

  activeOwedUsers.forEach((u, idx) => {
    const safeName = escapeMarkdownText(u.name);
    outText +=
      `\n${idx + 1}. 👤 *${safeName}* (\`${u.uid}\`)\n` +
      `    💰 *Due:* *${formatAmount(u.userTotalDue)}*  (Wallet: *${formatAmount(u.finalWalletBalance)}* · Pending: *${formatAmount(u.finalPendingBalance)}*)\n` +
      `    🔢 *Nos:* Avail *${u.finalAvailCount}* · Pending *${u.pendingCount}*\n`;

    actionRows.push([
      {
        text: sanitizeButtonText(
          `👤 ${u.name} (${formatAmount(u.userTotalDue)})`,
        ),
        callback_data: `usr_view_${u.uid}`,
      },
    ]);
  });

  if (outText.length > 3850) {
    outText = `${outText.slice(0, 3800).trim()}\n\n_...তালিকা দীর্ঘ হওয়ায় প্রথম অংশ প্রদর্শিত হয়েছে।_`;
  }

  const markup =
    actionRows.length > 0 && actionRows.length <= 35
      ? { reply_markup: { inline_keyboard: actionRows } }
      : getKeyboardForChat(adminChatId);

  try {
    return await sendInstant(adminChatId, outText.trim(), markup);
  } catch (_) {
    return bot.sendMessage(adminChatId, outText.replace(/[*_`]/g, "").trim(), {
      reply_markup: markup.reply_markup,
    });
  }
}

async function getAdminBalanceAccountingSummary(
  fallbackRate = 0,
  countries = [],
) {
  const [reportsRes, withdrawsRes, usersRes] = await Promise.all([
    supabase
      .from("user_reports")
      .select(
        "id, chat_id, status, rate_earned, country_id, report_number, withdrawal_id",
      ),
    supabase.from("withdrawals").select("id, amount, status"),
    supabase
      .from("name_verifications")
      .select("chat_id, wallet_balance, withdrawable_count, new_balance"),
  ]);

  const reports = reportsRes.error ? [] : reportsRes.data || [];
  const withdraws = withdrawsRes.error ? [] : withdrawsRes.data || [];
  const users = usersRes.error ? [] : usersRes.data || [];

  const getRowAmount = (r) => {
    if (Number(r.rate_earned) > 0) return Number(r.rate_earned);
    const matchedCountry =
      countries.find((c) => Number(c.id) === Number(r.country_id)) ||
      detectCountryFromNumber(r.report_number, countries).country;
    return getCountryRateForReport(matchedCountry, fallbackRate);
  };

  const withdrawalStatusMap = new Map();
  let withdrawPendingBalance = 0;
  let withdrawPendingCount = 0;
  let withdrawSuccessBalance = 0;
  let withdrawSuccessCount = 0;

  for (const w of withdraws) {
    withdrawalStatusMap.set(Number(w.id), w.status);
    const amt = Number(w.amount) || 0;
    if (w.status === "PENDING") {
      withdrawPendingCount += 1;
      withdrawPendingBalance = Number(
        (withdrawPendingBalance + amt).toFixed(4),
      );
    } else if (w.status === "SUCCESS") {
      withdrawSuccessCount += 1;
      withdrawSuccessBalance = Number(
        (withdrawSuccessBalance + amt).toFixed(4),
      );
    }
  }

  let unwithdrawnApprovedBalance = 0;
  let unwithdrawnApprovedCount = 0;
  let pendingBalance = 0;
  let pendingCount = 0;

  for (const r of reports) {
    if (r.status === "DIGIT_SUCCESS") {
      const wdId = r.withdrawal_id ? Number(r.withdrawal_id) : null;
      const wdStatus = wdId ? withdrawalStatusMap.get(wdId) : null;
      if (!wdId || wdStatus === "REJECTED") {
        unwithdrawnApprovedCount += 1;
        unwithdrawnApprovedBalance = Number(
          (unwithdrawnApprovedBalance + getRowAmount(r)).toFixed(4),
        );
      }
    } else if (r.status === "PENDING_26H") {
      pendingCount += 1;
      pendingBalance = Number((pendingBalance + getRowAmount(r)).toFixed(4));
    }
  }

  let usersWalletTotal = 0;
  let usersNewBalTotal = 0;
  for (const u of users) {
    if (Number(u.chat_id) === Number(ADMIN_ID)) continue;
    const availCnt = Number(u.withdrawable_count) || 0;
    const wBal = availCnt > 0 ? Number(u.wallet_balance) || 0 : 0;
    usersWalletTotal = Number((usersWalletTotal + wBal).toFixed(4));
    usersNewBalTotal = Number(
      (usersNewBalTotal + (Number(u.new_balance) || 0)).toFixed(4),
    );
  }

  const currentUserTotalBalance =
    unwithdrawnApprovedCount > 0 || usersWalletTotal > 0
      ? Number(
          Math.max(unwithdrawnApprovedBalance, usersWalletTotal).toFixed(4),
        )
      : 0;

  const effectivePendingBalance =
    pendingCount > 0 ? Number(pendingBalance.toFixed(4)) : usersNewBalTotal;

  return {
    currentUserTotalBalance,
    currentUserCount: unwithdrawnApprovedCount,
    pendingBalance: effectivePendingBalance,
    pendingCount,
    withdrawPendingBalance,
    withdrawPendingCount,
    withdrawSuccessBalance,
    withdrawSuccessCount,
  };
}

async function sendAdminDashboardMenu(chatId) {
  const [
    botActive,
    currentHoldHours,
    currentVerifySec,
    pendingRes,
    countries,
    fallbackRate,
  ] = await Promise.all([
    getBotActiveStatus(true),
    getHoldHours(),
    getVerifySeconds(),
    supabase.from("withdrawals").select("id, amount").eq("status", "PENDING"),
    getAllCountries(true),
    getUserWorkRate(),
  ]);

  const [withdrawEnabled, accounting] = await Promise.all([
    getWithdrawSystemEnabled(),
    getAdminBalanceAccountingSummary(fallbackRate, countries),
  ]);

  const pendingRows = pendingRes.data || [];
  const pendingCount = pendingRows.length;
  const pendingTotalAmount = pendingRows.reduce(
    (sum, r) => sum + (Number(r.amount) || 0),
    0,
  );
  const totalCap = countries.reduce(
    (sum, c) => sum + (Number(c.total_capacity) || 0),
    0,
  );

  return sendInstant(
    chatId,
    `📊 *${toStylishTitle("Admin Dashboard")}*\n` +
      `━━━━━━━━━━━━━━━━━━━━\n` +
      `💰 *${toStylishTitle("Balance Accounting")}*\n` +
      `• *Current User Total Balance:* *${formatAmount(accounting.currentUserTotalBalance)}* (*${accounting.currentUserCount}* nos)\n` +
      `• *Pending Balance:* *${formatAmount(accounting.pendingBalance)}* (*${accounting.pendingCount}* nos)\n` +
      `• *Withdraw Pending Balance:* *${formatAmount(accounting.withdrawPendingBalance)}* (*${accounting.withdrawPendingCount}* req)\n` +
      `• *Withdraw Success Balance:* *${formatAmount(accounting.withdrawSuccessBalance)}* (*${accounting.withdrawSuccessCount}* req)\n` +
      `━━━━━━━━━━━━━━━━━━━━\n` +
      `• *Bot Status:* *${botActive ? "🟢 ON (Active)" : "🔴 OFF (Maintenance)"}*\n` +
      `• *Verify Wait Time:* *${currentVerifySec}s*\n` +
      `• *Full Report Window:* *${formatNumberValue(currentHoldHours)}* hours\n` +
      `• *Withdraw System:* *${withdrawEnabled ? "🟢 ON" : "🔴 OFF"}*\n` +
      `• *Countries:* *${countries.length}* (Capacity: *${totalCap}*)\n` +
      `• *Pending Withdraws:* *${pendingCount}* (*${formatAmount(pendingTotalAmount)}*)\n\n` +
      `_প্রয়োজনীয় অপশনটি নির্বাচন করুন:_`,
    {
      reply_markup: {
        inline_keyboard: [
          [
            {
              text: botActive
                ? "🔴 Turn Bot OFF (Maintenance)"
                : "🟢 Turn Bot ON (Live)",
              callback_data: "adm_toggle_bot",
            },
          ],
          [
            { text: "🌍 Capacity", callback_data: "cap_manage_list" },
            { text: "➕ Add Country", callback_data: "cap_add_prompt" },
          ],
          [{ text: "⏱️ Verify Seconds", callback_data: "adm_set_verify_sec" }],
          [
            {
              text: withdrawEnabled
                ? "🔒 Turn Withdraw OFF"
                : "🔓 Turn Withdraw ON",
              callback_data: "adm_toggle_withdraw",
            },
          ],
          [
            {
              text: `💸 Withdraw Request (${pendingCount})`,
              callback_data: "adm_wd_list",
            },
          ],
          [
            { text: "✅ Success Withdraw", callback_data: "adm_wd_success" },
            { text: "❌ Reject Withdraw", callback_data: "adm_wd_reject" },
          ],
          [
            {
              text: "📈 All User Report",
              callback_data: "adm_all_user_report",
            },
            { text: "📣 Broadcast", callback_data: "adm_broadcast" },
          ],
          [
            { text: "💵 User Balances", callback_data: "adm_user_balances" },
            {
              text: "🔢 Not Withdrawn Nos",
              callback_data: "adm_not_withdrawn",
            },
          ],
          [
            { text: "👤 User Info", callback_data: "adm_user_info" },
            { text: "👥 All Users", callback_data: "adm_all_users" },
          ],
        ],
      },
    },
  );
}

async function promptHoldHoursInput(chatId) {
  const currentHours = await getHoldHours();
  await upsertUserState(chatId, { step: "ADMIN_AWAITING_HOLD_HOURS" });

  return sendInstant(
    chatId,
    `⏱️ *${toStylishTitle("Success Hold Hours")}*\n━━━━━━━━━━━━━━━━━━━━\n• *Current Hold Time:* *${formatNumberValue(currentHours)}* hours\n\nনম্বর অনুমোদনের পর কত ঘণ্টা পেন্ডিং দেখাতে চান তা লিখে পাঠান (যেমন: \`26\`, \`12\`, \`24\` বা \`0.5\`):`,
    getKeyboardForChat(chatId),
  );
}

async function promptVerifySecondsInput(chatId) {
  const currentSec = await getVerifySeconds();
  await upsertUserState(chatId, { step: "ADMIN_AWAITING_VERIFY_SEC" });

  return sendInstant(
    chatId,
    `⏱️ *${toStylishTitle("Verify Wait Seconds")}*\n━━━━━━━━━━━━━━━━━━━━\n• *Current Wait Time:* *${currentSec}s*\n\nঅ্যাকাউন্ট Success করার পর ইউজারকে কত সেকেন্ড অপেক্ষা করতে হবে তা লিখে পাঠান (যেমন: \`600\` বা \`400\`):`,
    getKeyboardForChat(chatId),
  );
}

function formatSingleWithdrawCard(w) {
  const statusBadge =
    w.status === "SUCCESS"
      ? "✅ COMPLETED"
      : w.status === "REJECTED"
        ? "❌ REJECTED"
        : "⏳ PENDING";

  const cardTitle =
    w.status === "SUCCESS"
      ? "Success Withdraw"
      : w.status === "REJECTED"
        ? "Rejected Withdraw"
        : "Withdraw Request";

  const safeName = escapeMarkdownText(w.full_name || "User");
  const safeUsername = w.username
    ? escapeMarkdownText(
        String(w.username).startsWith("@") ? w.username : `@${w.username}`,
      )
    : "Not set";
  const safeMethod = escapeMarkdownText(w.payment_method || "Binance");
  const safeBinanceId = escapeMarkdownText(w.binance_id || "N/A");
  const safeDates = escapeMarkdownText(
    w.report_dates || w.created_date || "N/A",
  );
  const safeTime = escapeMarkdownText(w.created_at_dhaka || "N/A");

  const text =
    `💸 *${toStylishTitle(cardTitle)}*\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `🆔 *Withdraw ID:* \`${w.id}\`\n` +
    `👤 *Name:* *${safeName}*\n` +
    `🔹 *Username:* ${safeUsername}\n` +
    `🆔 *TG ID:* \`${w.chat_id}\`\n` +
    `🟡 *Method:* *${safeMethod}*\n` +
    `🆔 *Binance User:* \`${safeBinanceId}\`\n` +
    `🔢 *Count:* *${w.count_used || 0}*  ·  💰 *Amount:* *${formatAmount(w.amount)}*\n` +
    `📅 *Dates:* ${safeDates}\n` +
    `🕒 *Time:* _${safeTime}_\n` +
    `📌 *Status:* *${statusBadge}*`;

  let inlineKeyboard;
  if (w.status === "SUCCESS") {
    inlineKeyboard = [[{ text: "✅ Success", callback_data: "wd_done_noop" }]];
  } else if (w.status === "REJECTED") {
    inlineKeyboard = [[{ text: "❌ Rejected", callback_data: "wd_done_noop" }]];
  } else {
    inlineKeyboard = [
      [
        { text: "✅ Success", callback_data: `wd_approve_${w.id}` },
        { text: "❌ Reject", callback_data: `wd_reject_${w.id}` },
      ],
    ];
  }

  return {
    text,
    replyMarkup: { inline_keyboard: inlineKeyboard },
  };
}

async function sendWithdrawRequestsList(chatId, filterStatus = "PENDING") {
  const normalizedStatus = String(filterStatus || "PENDING").toUpperCase();

  const { data: rows, error } = await supabase
    .from("withdrawals")
    .select("*")
    .eq("status", normalizedStatus)
    .order("id", { ascending: false })
    .limit(10);

  if (error) {
    console.error("Withdraw List Fetch Error:", error);
    return sendInstant(
      chatId,
      "❌ Withdraw তালিকা লোড করা যায়নি।",
      getKeyboardForChat(chatId),
    );
  }

  if (!rows || rows.length === 0) {
    const emptyLabel =
      normalizedStatus === "SUCCESS"
        ? "Success Withdraw"
        : normalizedStatus === "REJECTED"
          ? "Reject Withdraw"
          : "Withdraw Request";

    return sendInstant(
      chatId,
      `💸 *${toStylishTitle(emptyLabel)}*\n━━━━━━━━━━━━━━━━━━━━\n_বর্তমানে কোনো ${emptyLabel} পাওয়া যায়নি।_`,
      getKeyboardForChat(chatId),
    );
  }

  await Promise.all(
    rows.map(async (w) => {
      const card = formatSingleWithdrawCard(w);
      try {
        await sendInstant(chatId, card.text, {
          reply_markup: card.replyMarkup,
        });
      } catch (_) {
        const plainText = card.text.replace(/[*_`]/g, "");
        await bot.sendMessage(chatId, plainText, {
          reply_markup: card.replyMarkup,
        });
      }
    }),
  );
}

async function updateSingleWithdrawCardMessage(
  adminChatId,
  messageId,
  withdrawalId,
) {
  const wdRecord = await getWithdrawalById(withdrawalId);
  if (!wdRecord) return;

  const card = formatSingleWithdrawCard(wdRecord);
  await bot
    .editMessageText(card.text, {
      chat_id: adminChatId,
      message_id: messageId,
      parse_mode: "Markdown",
      reply_markup: card.replyMarkup,
    })
    .catch(() => {});
}

async function promptAccountRateInput(chatId) {
  const currentRate = await getUserWorkRate();
  await upsertUserState(chatId, { step: "ADMIN_AWAITING_WORK_RATE" });

  return sendInstant(
    chatId,
    `💰 *${toStylishTitle("Account Rate")}*\n━━━━━━━━━━━━━━━━━━━━\n• *Current Rate:* *${formatAmount(currentRate)}* / count\n\nনতুন *Account Rate* লিখে পাঠান (যেমন: \`10\` বা \`5.5\`):`,
    getKeyboardForChat(chatId),
  );
}

async function promptUserInfoLookup(chatId) {
  await upsertUserState(chatId, { step: "ADMIN_AWAITING_USER_INFO_ID" });

  return sendInstant(
    chatId,
    `👤 *${toStylishTitle("User Info Lookup")}*\n━━━━━━━━━━━━━━━━━━━━\nযে ইউজারের বিস্তারিত তথ্য দেখতে চান তার *User ID* লিখে পাঠান:`,
    getKeyboardForChat(chatId),
  );
}

// /capacity command
bot.onText(/^\/capacity(?:@[\w_]+)?(?:\s|$)/i, async (msg) => {
  if (!isPrivateChat(msg)) return;
  if (Number(msg.chat.id) !== Number(ADMIN_ID)) {
    const joinCheck = await checkUserJoinedAllRequired(msg.chat.id);
    if (!joinCheck.ok) {
      return sendForceJoinPrompt(msg.chat.id, joinCheck.missing);
    }
  }
  return sendCountryCapacityOverview(msg.chat.id);
});

bot.onText(/^\/botoff(?:@[\w_]+)?$/i, async (msg) => {
  if (!isPrivateChat(msg)) return;
  if (Number(msg.chat.id) !== Number(ADMIN_ID)) return;
  await setBotActiveStatus(false);
  return sendInstant(
    msg.chat.id,
    `🔴 *${toStylishTitle("Bot Turned OFF")}*\n━━━━━━━━━━━━━━━━━━━━\nবট এখন *Maintenance* মোডে আছে। ইউজার নম্বর সাবমিট করতে গেলে মেইনটেন্যান্স নোটিস দেখতে পাবে।`,
    getKeyboardForChat(msg.chat.id),
  );
});

bot.onText(/^\/boton(?:@[\w_]+)?$/i, async (msg) => {
  if (!isPrivateChat(msg)) return;
  if (Number(msg.chat.id) !== Number(ADMIN_ID)) return;
  await setBotActiveStatus(true);
  return sendInstant(
    msg.chat.id,
    `🟢 *${toStylishTitle("Bot Turned ON")}*\n━━━━━━━━━━━━━━━━━━━━\nবট আবার *Live* মোডে চালু হয়েছে। ইউজাররা স্বাভাবিকভাবে নম্বর সাবমিট করতে পারবেন।`,
    getKeyboardForChat(msg.chat.id),
  );
});

bot.onText(/\/broadcast(?:\s+([\s\S]+))?/, async (msg, match) => {
  if (!isPrivateChat(msg)) return;
  const chatId = msg.chat.id;
  if (Number(chatId) !== Number(ADMIN_ID)) return;
  const broadcastText = match?.[1]?.trim();
  if (!broadcastText) return promptBroadcastInput(chatId);
  return executeBroadcastPayload(chatId, { ...msg, text: broadcastText });
});

bot.onText(/\/(admin|panel)/, async (msg) => {
  if (!isPrivateChat(msg)) return;
  if (Number(msg.chat.id) !== Number(ADMIN_ID)) return;
  return sendAdminDashboardMenu(msg.chat.id);
});

bot.onText(/\/start/, async (msg) => {
  if (!isPrivateChat(msg)) return;
  const chatId = msg.chat.id;
  const tgName = getTelegramFullName(msg.from);
  const existingUser = await getUserState(chatId);
  const kb = getKeyboardForChat(chatId);

  if (Number(chatId) === Number(ADMIN_ID)) {
    const [botActive, currentHoldHours, currentVerifySec, todayCounts] =
      await Promise.all([
        getBotActiveStatus(true),
        getHoldHours(),
        getVerifySeconds(),
        getTodayAdminReportCounts(),
      ]);

    await upsertUserState(chatId, {
      full_name: existingUser?.full_name || tgName,
      username: msg.from?.username
        ? `@${msg.from.username}`
        : existingUser?.username || null,
      step: "VERIFIED",
      success_count: existingUser?.success_count || 0,
      withdrawable_count: existingUser?.withdrawable_count || 0,
      wallet_balance: Number(existingUser?.wallet_balance) || 0,
    });

    return sendInstant(
      chatId,
      `👑 *${toStylishTitle("Welcome Admin")}*, *${escapeMarkdownText(existingUser?.full_name || tgName)}*\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `• *Bot Status:* *${botActive ? "🟢 ON (Active)" : "🔴 OFF (Maintenance)"}*\n` +
        `⏱️ *Verify Wait:* *${currentVerifySec}s*  ·  📋 *Report:* *${formatNumberValue(currentHoldHours)}h*\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `📊 *${toStylishTitle("Today Report Counts")}*\n` +
        `• *⏳ Pending:* *${todayCounts.pending}*\n` +
        `• *✅ Success:* *${todayCounts.success}*\n` +
        `• *🧊 Frozen:* *${todayCounts.frozen}*\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `✨ _Thank you for managing NEXA TG SELL operations._`,
      kb,
    );
  }

  const joinCheck = await checkUserJoinedAllRequired(chatId);
  if (!joinCheck.ok) {
    return sendForceJoinPrompt(chatId, joinCheck.missing);
  }

  const displayName = existingUser?.full_name || tgName;
  const count = existingUser?.success_count || 0;
  const [botActive, pending26h, walletSummary] = await Promise.all([
    getBotActiveStatus(true),
    getPending26hInfo(chatId),
    getUserWalletSummary(chatId, existingUser),
  ]);

  await upsertUserState(chatId, {
    full_name: displayName,
    username: msg.from?.username
      ? `@${msg.from.username}`
      : existingUser?.username || null,
    step: "VERIFIED",
    success_count: existingUser?.success_count || 0,
    withdrawable_count: existingUser?.withdrawable_count || 0,
    wallet_balance: Number(existingUser?.wallet_balance) || 0,
  });

  const maintBanner = botActive
    ? `_রিপোর্ট জমা দিতে সরাসরি Number লিখে পাঠান।_`
    : `🛠️ *Bot Maintenance চলছে — বর্তমানে নতুন নম্বর সাবমিট সাময়িকভাবে বন্ধ।*`;

  return sendInstant(
    chatId,
    `✨ *${toStylishTitle("Welcome Back")}*, *${escapeMarkdownText(displayName)}*\n` +
      `━━━━━━━━━━━━━━━━━━━━\n` +
      `🟢 *Account:* *Verified Member*\n` +
      `🏆 *Success Count:* *${count}*\n` +
      `⏳ *Pending Count:* *${pending26h.count}*\n` +
      `💰 *Wallet Balance:* *${formatAmount(walletSummary.walletBalance)}*\n` +
      `━━━━━━━━━━━━━━━━━━━━\n` +
      `${maintBanner}\n` +
      `🤝 _Thank you for working with NEXA TG SELL!_`,
    kb,
  );
});

// Inline Buttons (Instant ACK + Cached Join Check)
bot.on("callback_query", async (query) => {
  const data = query.data;
  if (!query.message || query.message.chat?.type !== "private") {
    return ackCallback(query.id);
  }
  const clickerChatId = query.message.chat.id;
  const clickerId = Number(query.from?.id || clickerChatId);
  const kb = getKeyboardForChat(clickerChatId);

  if (data === "wd_done_noop" || data === "ver_done_noop") {
    return ackCallback(query.id);
  }

  if (data.startsWith("chk_ver_")) {
    const [, , , readyAtStr] = data.split("_");
    const readyAtMs = Number(readyAtStr);
    const leftSec = Math.ceil((readyAtMs - Date.now()) / 1000);

    if (leftSec > 0) {
      return ackCallback(query.id, {
        text: `⏳ Wait ${leftSec}s`,
        show_alert: false,
      });
    }

    await ackCallback(query.id, {
      text: "✅ Account Verification Successful",
    });

    await bot
      .editMessageReplyMarkup(
        {
          inline_keyboard: [
            [
              {
                text: "✅ Account Verification Successful",
                callback_data: "ver_done_noop",
              },
            ],
          ],
        },
        {
          chat_id: clickerChatId,
          message_id: query.message.message_id,
        },
      )
      .catch(() => {});
    return;
  }

  ackCallback(query.id);

  if (data === "force_join_verify") {
    const check = await checkUserJoinedAllRequired(clickerId, true);
    if (!check.ok) {
      return sendForceJoinPrompt(clickerChatId, check.missing);
    }

    const existingUser = await getUserState(clickerId);
    const wasAlreadyVerified = existingUser?.step === "VERIFIED";
    const fullName =
      getTelegramFullName(query.from) ||
      existingUser?.full_name ||
      `User ${clickerId}`;
    const usernameDisplay = query.from?.username
      ? `@${query.from.username}`
      : existingUser?.username || "Not set";

    await upsertUserState(clickerId, {
      full_name: fullName,
      username: query.from?.username
        ? `@${query.from.username}`
        : existingUser?.username || null,
      step: "VERIFIED",
      success_count: existingUser?.success_count || 0,
      withdrawable_count: existingUser?.withdrawable_count || 0,
      wallet_balance: Number(existingUser?.wallet_balance) || 0,
    });

    bot.deleteMessage(clickerChatId, query.message.message_id).catch(() => {});

    if (!wasAlreadyVerified && Number(clickerId) !== Number(ADMIN_ID)) {
      const timeInfo = getDhakaTimeInfo();
      bot
        .sendMessage(
          ADMIN_ID,
          `🔔 *${toStylishTitle("New Member Joined & Verified")}*\n` +
            `━━━━━━━━━━━━━━━━━━━━\n` +
            `👤 *Name:* *${escapeMarkdownText(fullName)}*\n` +
            `🔹 *Username:* ${escapeMarkdownText(usernameDisplay)}\n` +
            `🆔 *TG ID:* \`${clickerId}\`\n` +
            `🕒 *Time:* _${timeInfo.fullDateTime}_`,
          { parse_mode: "Markdown" },
        )
        .catch(() => {});
    }

    return sendInstant(
      clickerChatId,
      `✅ *${toStylishTitle("Access Verified")}*\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `All required *Group* and *Channel* memberships have been confirmed.\n` +
        `Use the menu below or send a *Number* directly to submit a report.`,
      getKeyboardForChat(clickerChatId),
    );
  }

  if (Number(clickerId) !== Number(ADMIN_ID)) {
    const joinCheck = await checkUserJoinedAllRequired(clickerId);
    if (!joinCheck.ok) {
      return sendForceJoinPrompt(clickerChatId, joinCheck.missing);
    }
  }

  if (data === "cap_manage_list") {
    if (Number(clickerId) !== Number(ADMIN_ID)) return;
    return sendCountryButtonsList(ADMIN_ID);
  } else if (data === "cap_add_prompt") {
    if (Number(clickerId) !== Number(ADMIN_ID)) return;
    await upsertUserState(ADMIN_ID, { step: "ADMIN_AWAITING_COUNTRY_ADD" });
    return sendInstant(
      ADMIN_ID,
      `🌍 *${toStylishTitle("Add Country")}*\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `শুধু Flag ও Country Name লিখুন (যেমন: \`🇨🇳 China\`):`,
      kb,
    );
  } else if (data.startsWith("cap_pick_")) {
    if (Number(clickerId) !== Number(ADMIN_ID)) return;
    const countryId = Number(data.split("_")[2]);
    const countries = await getAllCountries(false);
    const c = countries.find((item) => Number(item.id) === countryId);
    if (!c) return;

    await upsertUserState(ADMIN_ID, {
      step: "ADMIN_AWAITING_COUNTRY_CAP",
      active_report_id: countryId,
    });

    const exampleLine = `${formatNumberValue(c.rate)} ${formatNumberValue(c.new_rate)} ${formatNumberValue(c.spam_rate)} ${Number(c.total_capacity) || 0}`;

    return sendInstant(
      ADMIN_ID,
      `✏️ *${toStylishTitle(`${c.flag || "🌍"} ${c.country_name}`)}*\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `বর্তমান:\n` +
        `• Free: *${formatAmount(c.rate)}*\n` +
        `• New: *${formatAmount(c.new_rate)}*\n` +
        `• Spam: *${formatAmount(c.spam_rate)}*\n` +
        `• Capacity: *${Number(c.total_capacity) || 0}*\n\n` +
        `Space দিয়ে *Free*, *New*, *Spam* ও *Capacity* লিখুন:\n` +
        `\`${exampleLine}\``,
      kb,
    );
  }

  if (data === "wd_history") {
    return sendUserWithdrawHistory(clickerChatId);
  } else if (data === "adm_toggle_bot") {
    if (Number(clickerId) !== Number(ADMIN_ID)) return;
    const currentBotActive = await getBotActiveStatus(true);
    await setBotActiveStatus(!currentBotActive);
    return sendAdminDashboardMenu(ADMIN_ID);
  } else if (data === "adm_toggle_withdraw") {
    if (Number(clickerId) !== Number(ADMIN_ID)) return;
    const currentStatus = await getWithdrawSystemEnabled(true);
    await setWithdrawSystemEnabled(!currentStatus);
    return sendAdminDashboardMenu(ADMIN_ID);
  } else if (data === "adm_set_rate") {
    if (Number(clickerId) !== Number(ADMIN_ID)) return;
    return promptAccountRateInput(ADMIN_ID);
  } else if (data === "adm_set_hold_hours") {
    if (Number(clickerId) !== Number(ADMIN_ID)) return;
    return promptHoldHoursInput(ADMIN_ID);
  } else if (data === "adm_set_verify_sec") {
    if (Number(clickerId) !== Number(ADMIN_ID)) return;
    return promptVerifySecondsInput(ADMIN_ID);
  } else if (data.startsWith("pend_date_")) {
    if (Number(clickerId) !== Number(ADMIN_ID)) return;
    const targetDateKey = data.replace(/^pend_date_/, "");
    return sendPendingNumbersList(ADMIN_ID, null, targetDateKey);
  } else if (data.startsWith("batch_date_ok_")) {
    if (Number(clickerId) !== Number(ADMIN_ID)) return;
    const targetDateKey = data.replace(/^batch_date_ok_/, "");
    const res = await manuallyApproveDatePending(targetDateKey);
    if (!res.ok) {
      return sendInstant(ADMIN_ID, `⚠️ ${res.message}`, kb);
    }
    const timeInfo = getDhakaTimeInfo();
    const doneMsg =
      `✅ *${toStylishTitle(`Date Success (${res.dateKey})`)}*\n` +
      `━━━━━━━━━━━━━━━━━━━━\n` +
      `• *Users Approved:* *${res.userCount}*\n` +
      `• *Total Approved:* *+${res.totalApproved}* numbers\n` +
      `• *Total Wallet Credited:* *+${formatAmount(res.totalWalletAdded)}*\n` +
      `🕒 *Time:* _${timeInfo.fullDateTime}_`;
    return bot
      .editMessageText(doneMsg, {
        chat_id: ADMIN_ID,
        message_id: query.message.message_id,
        parse_mode: "Markdown",
      })
      .catch(() => sendInstant(ADMIN_ID, doneMsg, kb));
  } else if (data.startsWith("batch_date_freeze_")) {
    if (Number(clickerId) !== Number(ADMIN_ID)) return;
    const targetDateKey = data.replace(/^batch_date_freeze_/, "");
    const res = await manuallyFreezeDatePending(targetDateKey);
    if (!res.ok) {
      return sendInstant(ADMIN_ID, `⚠️ ${res.message}`, kb);
    }
    const timeInfo = getDhakaTimeInfo();
    const doneMsg =
      `🧊 *${toStylishTitle(`Date Frozen (${res.dateKey})`)}*\n` +
      `━━━━━━━━━━━━━━━━━━━━\n` +
      `• *Users Notified:* *${res.userCount}*\n` +
      `• *Total Frozen:* *${res.totalFrozen}* numbers\n` +
      `🕒 *Time:* _${timeInfo.fullDateTime}_`;
    return bot
      .editMessageText(doneMsg, {
        chat_id: ADMIN_ID,
        message_id: query.message.message_id,
        parse_mode: "Markdown",
      })
      .catch(() => sendInstant(ADMIN_ID, doneMsg, kb));
  } else if (data === "batch_ok_all_remaining") {
    if (Number(clickerId) !== Number(ADMIN_ID)) return;

    const res = await manuallyApproveAllRemainingPending();
    if (!res.ok) {
      return sendInstant(ADMIN_ID, `⚠️ ${res.message}`, kb);
    }

    const activePendingUsers = res.userSummaries.filter(
      (u) => Number(u.count) > 0,
    );
    const timeInfo = getDhakaTimeInfo();
    const breakdownLines = activePendingUsers
      .slice(0, 15)
      .map(
        (u, idx) =>
          `${idx + 1}. *${escapeMarkdownText(u.userName)}* (\`${u.uid}\`) · *+${u.count}* · *+${formatAmount(u.added)}*`,
      )
      .join("\n");

    const doneMsg =
      `⚡ *${toStylishTitle("All Remaining Success Completed")}*\n` +
      `━━━━━━━━━━━━━━━━━━━━\n` +
      `• *Pending Users Approved:* *${activePendingUsers.length}*\n` +
      `• *Total Approved:* *+${res.totalApproved}* numbers\n` +
      `• *Total Wallet Credited:* *+${formatAmount(res.totalWalletAdded)}*\n` +
      `🕒 *Time:* _${timeInfo.fullDateTime}_\n\n` +
      `${breakdownLines}`;

    return bot
      .editMessageText(doneMsg, {
        chat_id: ADMIN_ID,
        message_id: query.message.message_id,
        parse_mode: "Markdown",
      })
      .catch(() => sendInstant(ADMIN_ID, doneMsg, kb));
  } else if (data.startsWith("batch_ok_")) {
    if (Number(clickerId) !== Number(ADMIN_ID)) return;
    const [, , targetUidStr, limitStr] = data.split("_");
    const limitVal = Number(limitStr) > 0 ? Number(limitStr) : null;
    const res = await manuallyApproveUserBatch(Number(targetUidStr), limitVal);
    if (!res.ok) {
      return sendInstant(ADMIN_ID, `⚠️ ${res.message}`, kb);
    }
    const timeInfo = getDhakaTimeInfo();
    const doneMsg =
      `⚡ *${toStylishTitle("Batch Final Success")}*\n` +
      `━━━━━━━━━━━━━━━━━━━━\n` +
      `👤 *User:* *${escapeMarkdownText(res.userName)}* (\`${res.uid}\`)\n` +
      `✅ *Approved:* *+${res.approvedCount}* numbers\n` +
      `💵 *Added to Wallet:* *+${formatAmount(res.totalTransferred)}*\n` +
      `💳 *New Balance:* *${formatAmount(res.nextNewBalance)}*\n` +
      `💰 *Wallet Balance:* *${formatAmount(res.nextWalletBalance)}*\n` +
      `🕒 *Time:* _${timeInfo.fullDateTime}_`;
    return bot
      .editMessageText(doneMsg, {
        chat_id: ADMIN_ID,
        message_id: query.message.message_id,
        parse_mode: "Markdown",
      })
      .catch(() => sendInstant(ADMIN_ID, doneMsg, kb));
  } else if (data.startsWith("manual_ok_")) {
    if (Number(clickerId) !== Number(ADMIN_ID)) return;
    const [, , reportIdStr] = data.split("_");
    const res = await manuallyApprovePendingReport(Number(reportIdStr));
    if (!res.ok) {
      return sendInstant(ADMIN_ID, `⚠️ ${res.message}`, kb);
    }
    const timeInfo = getDhakaTimeInfo();
    const doneMsg =
      `✅ *${toStylishTitle("Manual Final Success")}*\n` +
      `━━━━━━━━━━━━━━━━━━━━\n` +
      `🆔 *Report ID:* \`${res.report.id}\`\n` +
      `👤 *User:* *${escapeMarkdownText(res.report.full_name || `User ${res.report.chat_id}`)}* (\`${res.report.chat_id}\`)` +
      `${highlightNumberBlock(res.report.report_number || "N/A")}` +
      `💵 *Added:* *${formatAmount(res.earnedRate)}*\n` +
      `🕒 *Time:* _${timeInfo.fullDateTime}_`;
    return bot
      .editMessageText(doneMsg, {
        chat_id: ADMIN_ID,
        message_id: query.message.message_id,
        parse_mode: "Markdown",
      })
      .catch(() => sendInstant(ADMIN_ID, doneMsg, kb));
  } else if (data === "adm_broadcast") {
    if (Number(clickerId) !== Number(ADMIN_ID)) return;
    return promptBroadcastInput(ADMIN_ID);
  } else if (data === "adm_all_user_report") {
    if (Number(clickerId) !== Number(ADMIN_ID)) return;
    return sendAllUserReportMenu(ADMIN_ID);
  } else if (
    data === "allrep_daily" ||
    data === "allrep_monthly" ||
    data === "allrep_lifetime"
  ) {
    if (Number(clickerId) !== Number(ADMIN_ID)) return;

    const timeInfo = getDhakaTimeInfo();
    const [holdHours, repRes, usersRes] = await Promise.all([
      getHoldHours(),
      supabase
        .from("user_reports")
        .select(
          "chat_id, full_name, status, report_date, report_month, created_at",
        )
        .order("id", { ascending: false })
        .limit(1000),
      supabase.from("name_verifications").select("chat_id, full_name"),
    ]);

    if (repRes.error) {
      return sendInstant(ADMIN_ID, "❌ রিপোর্ট লোড করা যায়নি।", kb);
    }

    const usersMap = {};
    for (const u of usersRes.data || []) {
      usersMap[Number(u.chat_id)] = u.full_name;
    }

    const periodType =
      data === "allrep_daily"
        ? "daily"
        : data === "allrep_monthly"
          ? "monthly"
          : "lifetime";

    const reportText = formatAllUsersPeriodReport(
      repRes.data || [],
      usersMap,
      periodType,
      timeInfo,
      holdHours,
    );

    return sendInstant(ADMIN_ID, reportText, kb);
  } else if (data === "adm_wd_list") {
    if (Number(clickerId) !== Number(ADMIN_ID)) return;
    return sendWithdrawRequestsList(ADMIN_ID, "PENDING");
  } else if (data === "adm_wd_success") {
    if (Number(clickerId) !== Number(ADMIN_ID)) return;
    return sendWithdrawRequestsList(ADMIN_ID, "SUCCESS");
  } else if (data === "adm_wd_reject") {
    if (Number(clickerId) !== Number(ADMIN_ID)) return;
    return sendWithdrawRequestsList(ADMIN_ID, "REJECTED");
  } else if (data === "adm_user_balances") {
    if (Number(clickerId) !== Number(ADMIN_ID)) return;
    return sendUserBalancesBreakdown(ADMIN_ID);
  } else if (data === "adm_not_withdrawn") {
    if (Number(clickerId) !== Number(ADMIN_ID)) return;
    return sendNotWithdrawnNumbersList(ADMIN_ID);
  } else if (data === "adm_dl_not_withdrawn") {
    if (Number(clickerId) !== Number(ADMIN_ID)) return;
    return sendNotWithdrawnNumbersFile(ADMIN_ID);
  } else if (data === "adm_user_info") {
    if (Number(clickerId) !== Number(ADMIN_ID)) return;
    return promptUserInfoLookup(ADMIN_ID);
  } else if (data === "adm_all_users") {
    if (Number(clickerId) !== Number(ADMIN_ID)) return;
    return sendAllVerifiedUsersList(ADMIN_ID);
  } else if (data.startsWith("usr_view_")) {
    if (Number(clickerId) !== Number(ADMIN_ID)) return;
    const targetId = Number(data.split("_")[2]);
    return sendUserInfoCard(ADMIN_ID, targetId);
  } else if (data === "search_pending_num") {
    if (Number(clickerId) !== Number(ADMIN_ID)) return;
    await upsertUserState(ADMIN_ID, { step: "ADMIN_AWAITING_PENDING_SEARCH" });
    return sendInstant(
      ADMIN_ID,
      `🔍 *${toStylishTitle("Search Pending Number")}*\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `যে নম্বরটি খুঁজতে চান তা লিখে পাঠান (পুরো নম্বর বা শেষের কয়েকটি ডিজিট দিলেও হবে):`,
      kb,
    );
  } else if (data.startsWith("ask_freeze_")) {
    if (Number(clickerId) !== Number(ADMIN_ID)) return;
    const [, , reportIdStr, targetUserIdStr] = data.split("_");
    return sendFreezeConfirmationPrompt(
      ADMIN_ID,
      Number(reportIdStr),
      Number(targetUserIdStr),
    );
  } else if (data.startsWith("cancel_freeze_")) {
    if (Number(clickerId) !== Number(ADMIN_ID)) return;
    const [, , reportIdStr] = data.split("_");
    return bot
      .editMessageText(
        `✖️ *${toStylishTitle("Freeze Cancelled")}*\n━━━━━━━━━━━━━━━━━━━━\nReport ID \`${reportIdStr}\` ফ্রোজেন করা বাতিল করা হয়েছে।`,
        {
          chat_id: ADMIN_ID,
          message_id: query.message.message_id,
          parse_mode: "Markdown",
        },
      )
      .catch(() => {});
  } else if (data.startsWith("freeze_26h_")) {
    if (Number(clickerId) !== Number(ADMIN_ID)) return;

    const [, , reportIdStr, targetUserIdStr] = data.split("_");
    const reportId = Number(reportIdStr);
    const targetUserId = Number(targetUserIdStr);
    const report = await getReportById(reportId);
    if (!report || report.status === "FROZEN") return;

    const timeInfo = getDhakaTimeInfo();
    const numVal = report.report_number || "N/A";
    const digVal = report.digit_code || "-";

    await updateReportById(reportId, { status: "FROZEN" });
    const pending26hInfo = await getPending26hInfo(targetUserId);

    const doneText =
      `🧊 *${toStylishTitle("Marked as Frozen")}*\n` +
      `━━━━━━━━━━━━━━━━━━━━\n` +
      `🆔 *Report ID:* \`${reportId}\`\n` +
      `👤 *User:* *${escapeMarkdownText(report.full_name || `User ${targetUserId}`)}* (\`${targetUserId}\`)` +
      `${highlightNumberBlock(numVal)}` +
      `🕒 *Time:* _${timeInfo.fullDateTime}_`;

    await Promise.all([
      bot
        .sendMessage(
          targetUserId,
          `🧊 *${toStylishTitle("Account Frozen Alert")}*\n` +
            `━━━━━━━━━━━━━━━━━━━━\n` +
            `📱 *Number:* \`${numVal}\`\n` +
            `🔢 *Digit:* \`${digVal}\`\n` +
            `🕒 *Time:* _${timeInfo.fullDateTime}_\n` +
            `⏳ *Remaining Pending:* *${pending26hInfo.count}*\n\n` +
            `৪৮ ঘণ্টার রিভিউ সময়ের মধ্যে আপনার এই নম্বরটি নষ্ট/ফ্রোজেন হিসেবে চিহ্নিত হয়েছে। আপনি *📊 Report Check* থেকে এটি দেখতে পারবেন।`,
          { parse_mode: "Markdown", ...getKeyboardForChat(targetUserId) },
        )
        .catch(() => {}),
      bot
        .editMessageText(doneText, {
          chat_id: ADMIN_ID,
          message_id: query.message.message_id,
          parse_mode: "Markdown",
        })
        .catch(() => sendInstant(ADMIN_ID, doneText, kb)),
    ]);
    return;
  } else if (data.startsWith("verify_")) {
    const targetUserId = Number(data.split("_")[1]);
    const userRecord = await getUserState(targetUserId);
    const verifiedName = userRecord?.full_name || "User";
    if (userRecord?.step === "VERIFIED") return;

    await upsertUserState(targetUserId, {
      full_name: verifiedName,
      step: "VERIFIED",
      success_count: userRecord?.success_count || 0,
      withdrawable_count: userRecord?.withdrawable_count || 0,
      wallet_balance: Number(userRecord?.wallet_balance) || 0,
    });

    await Promise.all([
      bot
        .sendMessage(
          targetUserId,
          `🎉 *${toStylishTitle("Verified Successfully")}*\n━━━━━━━━━━━━━━━━━━━━\nঅভিনন্দন *${escapeMarkdownText(verifiedName)}*! আপনার অ্যাকাউন্টটি সফলভাবে ভেরিফাইড হয়েছে। এখন আপনি সরাসরি *Number* লিখে রিপোর্ট জমা দিতে পারবেন।`,
          { parse_mode: "Markdown", ...getKeyboardForChat(targetUserId) },
        )
        .catch(() => {}),
      bot
        .editMessageText(
          `✅ ইউজার (${targetUserId}) - "${verifiedName}" সফলভাবে ভেরিফাইড হয়েছেন।`,
          {
            chat_id: ADMIN_ID,
            message_id: query.message.message_id,
          },
        )
        .catch(() => {}),
    ]);
    return;
  } else if (data.startsWith("senddigit_")) {
    const [, reportIdStr, userIdStr] = data.split("_");
    const reportId = Number(reportIdStr);
    const targetUserId = Number(userIdStr);
    const [report, userState] = await Promise.all([
      getReportById(reportId),
      getUserState(targetUserId),
    ]);
    const targetTgName =
      report?.full_name || userState?.full_name || `User ${targetUserId}`;
    const reportNumber = report?.report_number || "N/A";

    await Promise.all([
      updateReportById(reportId, { status: "AWAITING_DIGIT" }),
      upsertUserState(targetUserId, {
        step: "AWAITING_SECRET_DIGIT",
        active_report_id: reportId,
        active_report_number: reportNumber,
      }),
      bot
        .sendMessage(
          targetUserId,
          `🔐 *${toStylishTitle("Digit Verification Required")}*\n━━━━━━━━━━━━━━━━━━━━\n📱 *Number:* \`${reportNumber}\`\n\n_অনুগ্রহ করে এই মেসেজে Reply করে আপনার নির্ধারিত ডিজিট বা OTP পাঠান।_`,
          { parse_mode: "Markdown", ...digitForceReply },
        )
        .catch(() => {}),
      bot
        .editMessageText(
          `📤 *${toStylishTitle("Digit Requested")}*\n` +
            `━━━━━━━━━━━━━━━━━━━━\n` +
            `🆔 *Report ID:* \`${reportId}\`\n` +
            `👤 *Name:* *${escapeMarkdownText(targetTgName)}*\n` +
            `🆔 *TG ID:* \`${targetUserId}\`` +
            `${highlightNumberBlock(reportNumber)}`,
          {
            chat_id: ADMIN_ID,
            message_id: query.message.message_id,
            parse_mode: "Markdown",
          },
        )
        .catch(() => {}),
    ]);
    return;
  } else if (data.startsWith("rejectnum_")) {
    const [, reportIdStr, userIdStr] = data.split("_");
    const reportId = Number(reportIdStr);
    const targetUserId = Number(userIdStr);
    const [report, userState] = await Promise.all([
      getReportById(reportId),
      getUserState(targetUserId),
    ]);

    if (report?.status === "NUMBER_REJECTED") return;

    const effectiveUserId = Number(report?.chat_id || targetUserId);
    const targetTgName =
      report?.full_name || userState?.full_name || `User ${effectiveUserId}`;
    const reportNumber = report?.report_number || "N/A";

    const [, , restoredCountry] = await Promise.all([
      updateReportById(reportId, { status: "NUMBER_REJECTED" }),
      upsertUserState(effectiveUserId, {
        step: "VERIFIED",
        active_report_id: null,
        active_report_number: null,
      }),
      restoreCountryCapacityForReport(report),
    ]);

    const restoredLine = restoredCountry
      ? `📦 *Capacity Restored:* ${restoredCountry.flag || "🌍"} *${restoredCountry.country_name}* (+1 → *${restoredCountry.total_capacity}*)\n`
      : "";

    await Promise.all([
      bot
        .sendMessage(
          effectiveUserId,
          `❌ *${toStylishTitle("Number Not Accepted")}*\n` +
            `━━━━━━━━━━━━━━━━━━━━\n` +
            `আপনার জমা দেওয়া নম্বর (\`${reportNumber}\`) গ্রহণ করা যায়নি এবং এই নম্বরটি আর দ্বিতীয়বার দেওয়া যাবে না।`,
          { parse_mode: "Markdown", ...getKeyboardForChat(effectiveUserId) },
        )
        .catch(() => {}),
      bot
        .editMessageText(
          `🚫 *${toStylishTitle("Number Rejected")}*\n` +
            `━━━━━━━━━━━━━━━━━━━━\n` +
            `🆔 *Report ID:* \`${reportId}\`\n` +
            `👤 *Name:* *${escapeMarkdownText(targetTgName)}*\n` +
            `🆔 *TG ID:* \`${effectiveUserId}\`\n` +
            `${restoredLine}` +
            `${highlightNumberBlock(reportNumber)}`,
          {
            chat_id: ADMIN_ID,
            message_id: query.message.message_id,
            parse_mode: "Markdown",
          },
        )
        .catch(() => {}),
    ]);
    return;
  } else if (data.startsWith("digitsuccess_")) {
    const parts = data.split("_");
    const reportId = Number(parts[1] || 0);
    const targetUserId = Number(parts[2] || query.message.chat.id);

    const [
      report,
      userState,
      activeHoldHours,
      verifySeconds,
      fallbackRate,
      countries,
    ] = await Promise.all([
      getReportById(reportId),
      getUserState(targetUserId),
      getHoldHours(),
      getVerifySeconds(),
      getUserWorkRate(),
      getAllCountries(false),
    ]);

    if (
      report?.status === "PENDING_26H" ||
      report?.status === "DIGIT_SUCCESS"
    ) {
      return;
    }

    const matchedCountry =
      countries.find((c) => Number(c.id) === Number(report?.country_id)) ||
      detectCountryFromNumber(report?.report_number, countries).country;

    const earnedRate =
      Number(report?.rate_earned) > 0
        ? Number(report.rate_earned)
        : getCountryRateForReport(matchedCountry, fallbackRate);

    const holdDurationMs = activeHoldHours * 60 * 60 * 1000;
    const verifyReadyAtMs = Date.now() + verifySeconds * 1000;
    const targetTgName =
      report?.full_name || userState?.full_name || `User ${targetUserId}`;
    const numberVal = report?.report_number || "N/A";
    const digitVal = report?.digit_code || "N/A";
    const timeInfo = getDhakaTimeInfo();
    const holdExpiresIso = new Date(Date.now() + holdDurationMs).toISOString();

    await Promise.all([
      updateReportById(reportId, {
        status: "PENDING_26H",
        country_id: matchedCountry?.id || report?.country_id || null,
        country_name:
          matchedCountry?.country_name || report?.country_name || null,
        rate_earned: earnedRate,
        report_date: report?.report_date || timeInfo.reportDate,
        report_month: report?.report_month || timeInfo.reportMonth,
        created_at_dhaka: report?.created_at_dhaka || timeInfo.fullDateTime,
        hold_expires_at: holdExpiresIso,
      }),
      upsertUserState(targetUserId, {
        step: "VERIFIED",
        active_report_id: null,
        active_report_number: null,
      }),
    ]);

    const currentSuccessCount = Number(userState?.success_count || 0);
    const pending26hInfo = await getPending26hInfo(targetUserId);

    const sentUserMsg = await bot
      .sendMessage(
        targetUserId,
        `╭───────────────╮\n` +
          `  📱 *${toStylishTitle("Number Received")}*\n` +
          `╰───────────────╯\n` +
          `• *Number:* \`${numberVal}\`\n` +
          `• *Status:* *Successfully Received*\n` +
          `━━━━━━━━━━━━━━━━━━━━\n` +
          `⚠️ *Please logout the account from your device and wait ${verifySeconds} seconds.*\n` +
          `✅ *Your account will be verified automatically.*`,
        {
          parse_mode: "Markdown",
          reply_markup: {
            inline_keyboard: [
              [
                {
                  text: `⏳ Wait ${verifySeconds}s`,
                  callback_data: `chk_ver_${reportId}_${verifyReadyAtMs}`,
                },
              ],
            ],
          },
        },
      )
      .catch(() => null);

    if (sentUserMsg?.message_id) {
      const displayPrice =
        earnedRate > 0 ? earnedRate : Number(matchedCountry?.new_rate) || 0;

      setTimeout(async () => {
        const freshState = await getUserState(targetUserId, false);
        const prevNewBalance = Number(freshState?.new_balance || 0);
        const updatedNewBalance = Number(
          (prevNewBalance + displayPrice).toFixed(4),
        );

        await upsertUserState(targetUserId, {
          new_balance: updatedNewBalance,
        });

        await Promise.all([
          bot
            .editMessageReplyMarkup(
              {
                inline_keyboard: [
                  [
                    {
                      text: "✅ Account Verification Successful",
                      callback_data: "ver_done_noop",
                    },
                  ],
                ],
              },
              {
                chat_id: targetUserId,
                message_id: sentUserMsg.message_id,
              },
            )
            .catch(() => {}),
          bot
            .sendMessage(
              targetUserId,
              `╭────────────────────╮\n` +
                `  ✅ *${toStylishTitle("Verified Successfully")}*\n` +
                `╰────────────────────╯\n` +
                `📱 *Number:* \`${numberVal}\`\n` +
                `━━━━━━━━━━━━━━━━━━━━\n` +
                `📊 *Status:* *New Register*\n` +
                `💰 *Price:* *${formatAmount(displayPrice)}*\n` +
                `💳 *New Balance:* *${formatAmount(updatedNewBalance)}*\n` +
                `━━━━━━━━━━━━━━━━━━━━\n` +
                `_৪৮ ঘণ্টা রিপোর্ট চেকের পর চূড়ান্ত ব্যালেন্স ওয়ালেটে যুক্ত হবে।_`,
              {
                parse_mode: "Markdown",
                reply_to_message_id: sentUserMsg.message_id,
                ...getKeyboardForChat(targetUserId),
              },
            )
            .catch(() => {}),
        ]);
      }, verifySeconds * 1000);
    }

    await bot
      .editMessageText(
        `✅ *${toStylishTitle("Success Submitted")}*\n` +
          `━━━━━━━━━━━━━━━━━━━━\n` +
          `🆔 *Report ID:* \`${reportId}\`\n` +
          `👤 *Name:* *${escapeMarkdownText(targetTgName)}*\n` +
          `🆔 *TG ID:* \`${targetUserId}\`` +
          `${highlightNumberBlock(numberVal)}` +
          `${highlightSuccessBox("SUCCESS")}` +
          `🔢 *Digit:* \`${digitVal}\`\n` +
          `💵 *Rate:* *${formatAmount(earnedRate)}*\n` +
          `⏱️ *Verify Wait:* *${verifySeconds}s*\n` +
          `🕒 *Time:* _${timeInfo.fullDateTime}_\n` +
          `🏆 *Success Count:* *${currentSuccessCount}*\n` +
          `⏳ *${formatNumberValue(activeHoldHours)}h Pending:* *${pending26hInfo.count}* (*${pending26hInfo.remainingText}*)`,
        {
          chat_id: ADMIN_ID,
          message_id: query.message.message_id,
          parse_mode: "Markdown",
        },
      )
      .catch(() => {});
    return;
  } else if (data.startsWith("digitreject_")) {
    const [, reportIdStr, userIdStr] = data.split("_");
    const reportId = Number(reportIdStr);
    const targetUserId = Number(userIdStr);

    const [report, userState] = await Promise.all([
      getReportById(reportId),
      getUserState(targetUserId),
    ]);
    const targetTgName =
      report?.full_name || userState?.full_name || `User ${targetUserId}`;
    const numberVal = report?.report_number || "N/A";
    const digitVal = report?.digit_code || "N/A";
    const createTimeStr = getDhakaTimeInfo().fullDateTime;

    await Promise.all([
      updateReportById(reportId, { status: "DIGIT_REJECTED" }),
      upsertUserState(targetUserId, {
        step: "AWAITING_SECRET_DIGIT",
        active_report_id: reportId,
        active_report_number: numberVal,
      }),
      bot
        .sendMessage(
          targetUserId,
          `❌ *${toStylishTitle("Digit Rejected")}*\n━━━━━━━━━━━━━━━━━━━━\n📱 *Number:* \`${numberVal}\`\n🔢 *Submitted Digit:* \`${digitVal}\`\n🕒 *Time:* _${createTimeStr}_\n\n_অনুগ্রহ করে এই মেসেজে Reply করে উক্ত নম্বরের জন্য সঠিক ডিজিট বা OTP পুনরায় পাঠান।_`,
          { parse_mode: "Markdown", ...digitForceReply },
        )
        .catch(() => {}),
      bot
        .editMessageText(
          `🚫 *${toStylishTitle("Digit Rejected")}*\n` +
            `━━━━━━━━━━━━━━━━━━━━\n` +
            `🆔 *Report ID:* \`${reportId}\`\n` +
            `👤 *Name:* *${escapeMarkdownText(targetTgName)}*\n` +
            `🆔 *TG ID:* \`${targetUserId}\`` +
            `${highlightNumberBlock(numberVal)}` +
            `🔢 *Rejected Digit:* \`${digitVal}\`\n` +
            `🕒 *Time:* _${createTimeStr}_`,
          {
            chat_id: ADMIN_ID,
            message_id: query.message.message_id,
            parse_mode: "Markdown",
          },
        )
        .catch(() => {}),
    ]);
    return;
  } else if (data === "rep_all_pending") {
    if (Number(clickerId) !== Number(ADMIN_ID)) return;
    return sendPendingNumbersList(ADMIN_ID, null, null);
  } else if (data.startsWith("rep_")) {
    const timeInfo = getDhakaTimeInfo();
    const currentMonthKey = timeInfo.reportMonth;
    const prevMonthKey = getPreviousMonthKey(currentMonthKey);
    const isAdminClicker = Number(clickerId) === Number(ADMIN_ID);

    const [currentHoldHours, repRes, wRes] = await Promise.all([
      getHoldHours(),
      supabase
        .from("user_reports")
        .select("*")
        .eq("chat_id", clickerChatId)
        .order("id", { ascending: false })
        .limit(300),
      supabase
        .from("withdrawals")
        .select("id, status")
        .eq("chat_id", clickerChatId),
    ]);

    if (repRes.error) {
      return sendInstant(clickerChatId, "❌ রিপোর্ট লোড করা যায়নি।", kb);
    }

    const withdrawalMap = {};
    for (const w of wRes.data || []) {
      withdrawalMap[w.id] = w.status;
    }

    const normalizedRows = (repRes.data || []).map((row) => {
      const { dateKey, monthKey } = resolveRowDateAndMonth(row);
      return { ...row, _dateKey: dateKey, _monthKey: monthKey };
    });

    if (data === "rep_daily") {
      const dailyRows = normalizedRows.filter(
        (r) => r._dateKey === timeInfo.reportDate,
      );
      const formatted = formatGoodAndBadReports(
        dailyRows,
        `Daily Report (${timeInfo.reportDate})`,
        withdrawalMap,
        currentHoldHours,
        isAdminClicker,
      );
      return sendInstant(
        clickerChatId,
        formatted.text,
        formatted.keyboard || kb,
      );
    }

    if (data === "rep_curmonth") {
      const curMonthRows = normalizedRows.filter(
        (r) => r._monthKey === currentMonthKey,
      );
      const formatted = formatGoodAndBadReports(
        curMonthRows,
        `Current Month Report (${currentMonthKey})`,
        withdrawalMap,
        currentHoldHours,
        isAdminClicker,
      );
      return sendInstant(
        clickerChatId,
        formatted.text,
        formatted.keyboard || kb,
      );
    }

    if (data === "rep_prevmonth") {
      const prevMonthRows = normalizedRows.filter(
        (r) => r._monthKey === prevMonthKey,
      );
      const formatted = formatGoodAndBadReports(
        prevMonthRows,
        `Previous Month Report (${prevMonthKey})`,
        withdrawalMap,
        currentHoldHours,
        isAdminClicker,
      );
      return sendInstant(
        clickerChatId,
        formatted.text,
        formatted.keyboard || kb,
      );
    }
  } else if (data === "wd_start") {
    const isOpen = await getWithdrawSystemEnabled();
    if (!isOpen) {
      return sendWithdrawClosedNotice(clickerChatId);
    }

    const summary = await getUserWalletSummary(clickerChatId);
    const availCount = summary.availCount;
    const balance = summary.walletBalance;

    if (availCount <= 0 || balance <= 0) {
      return sendInstant(
        clickerChatId,
        "⚠️ বর্তমানে উইথড্র করার মতো কোনো উপলব্ধ ব্যালেন্স নেই।",
        kb,
      );
    }

    return sendInstant(
      clickerChatId,
      `🟡 *${toStylishTitle("Select Payment Method")}*\n━━━━━━━━━━━━━━━━━━━━\n🔢 *Count:* *${availCount}*\n💰 *Wallet Balance:* *${formatAmount(balance)}*\n\n_উইথড্র প্রক্রিয়া শুরু করতে নিচের *Binance* অপশনটি নির্বাচন করুন:_`,
      {
        reply_markup: {
          inline_keyboard: [
            [{ text: "🟡 Binance", callback_data: "wd_method_binance" }],
          ],
        },
      },
    );
  } else if (data === "wd_method_binance") {
    const isOpen = await getWithdrawSystemEnabled();
    if (!isOpen) {
      return sendWithdrawClosedNotice(clickerChatId);
    }

    const summary = await getUserWalletSummary(clickerChatId);
    const availCount = summary.availCount;
    const balance = summary.walletBalance;

    if (availCount <= 0 || balance <= 0) {
      return sendInstant(
        clickerChatId,
        "⚠️ বর্তমানে উইথড্র করার মতো কোনো ব্যালেন্স নেই।",
        kb,
      );
    }

    await upsertUserState(clickerChatId, { step: "AWAITING_BINANCE_ID" });
    return sendInstant(
      clickerChatId,
      `🟡 *${toStylishTitle("Binance Withdraw")}*\n━━━━━━━━━━━━━━━━━━━━\n🔢 *Count:* *${availCount}*\n💰 *Amount:* *${formatAmount(balance)}*\n\nঅনুগ্রহ করে আপনার সঠিক *Binance User / Pay ID* লিখে পাঠান:`,
      kb,
    );
  } else if (data.startsWith("wd_approve_")) {
    if (Number(clickerId) !== Number(ADMIN_ID)) return;
    const withdrawalId = Number(data.split("_")[2]);
    const wdRecord = await getWithdrawalById(withdrawalId);
    if (!wdRecord || wdRecord.status === "SUCCESS") return;

    const timeInfo = getDhakaTimeInfo();
    const userState = await getUserState(wdRecord.chat_id, false);
    const remainingWallet = Math.max(
      0,
      Number(
        (
          Number(userState?.wallet_balance || 0) - Number(wdRecord.amount || 0)
        ).toFixed(4),
      ),
    );

    await Promise.all([
      supabase
        .from("withdrawals")
        .update({ status: "SUCCESS", updated_at_dhaka: timeInfo.fullDateTime })
        .eq("id", withdrawalId),
      upsertUserState(wdRecord.chat_id, {
        step: "VERIFIED",
        success_count: 0,
        withdrawable_count: 0,
        wallet_balance: remainingWallet,
        last_payment_status: "Withdraw Completed",
      }),
      bot
        .sendMessage(
          wdRecord.chat_id,
          `🎉 *${toStylishTitle("Withdraw Success")}*\n━━━━━━━━━━━━━━━━━━━━\n🟡 *Method:* *${escapeMarkdownText(wdRecord.payment_method || "Binance")}*\n🆔 *Binance User:* \`${escapeMarkdownText(wdRecord.binance_id)}\`\n🔢 *Count:* *${wdRecord.count_used}*\n💰 *Amount:* *${formatAmount(wdRecord.amount)}*\n🕒 *Time:* _${timeInfo.fullDateTime}_\n📌 *Status:* *Withdraw Success*\n\nআপনার উইথড্র ব্যালেন্স সফলভাবে পাঠানো হয়েছে। অনুগ্রহ করে আপনার ওয়ালেট চেক করুন।`,
          { parse_mode: "Markdown", ...getKeyboardForChat(wdRecord.chat_id) },
        )
        .catch(() => {}),
      updateSingleWithdrawCardMessage(
        ADMIN_ID,
        query.message.message_id,
        withdrawalId,
      ),
    ]);
    return;
  } else if (data.startsWith("wd_reject_")) {
    if (Number(clickerId) !== Number(ADMIN_ID)) return;
    const withdrawalId = Number(data.split("_")[2]);
    const wdRecord = await getWithdrawalById(withdrawalId);
    if (!wdRecord || wdRecord.status === "REJECTED") return;

    const timeInfo = getDhakaTimeInfo();
    const userState = await getUserState(wdRecord.chat_id, false);
    const restoredCount =
      Number(userState?.withdrawable_count || 0) +
      Number(wdRecord.count_used || 0);
    const restoredSuccessCount =
      Number(userState?.success_count || 0) + Number(wdRecord.count_used || 0);
    const restoredWallet = Number(
      (
        Number(userState?.wallet_balance || 0) + Number(wdRecord.amount || 0)
      ).toFixed(4),
    );

    await Promise.all([
      supabase
        .from("withdrawals")
        .update({ status: "REJECTED", updated_at_dhaka: timeInfo.fullDateTime })
        .eq("id", withdrawalId),
      supabase
        .from("user_reports")
        .update({ withdrawal_id: null })
        .eq("withdrawal_id", withdrawalId),
      upsertUserState(wdRecord.chat_id, {
        step: "VERIFIED",
        success_count: restoredSuccessCount,
        withdrawable_count: restoredCount,
        wallet_balance: restoredWallet,
        last_payment_status: "Withdraw Declined",
      }),
      bot
        .sendMessage(
          wdRecord.chat_id,
          `❌ *${toStylishTitle("Withdraw Declined")}*\n━━━━━━━━━━━━━━━━━━━━\nআপনার উইথড্র অনুরোধটি অনুমোদন করা যায়নি এবং সংশ্লিষ্ট কাউন্ট ও ব্যালেন্স পুনরায় আপনার ওয়ালেটে যুক্ত করা হয়েছে।\n\n🔢 *Count:* *${wdRecord.count_used}*\n💰 *Amount:* *${formatAmount(wdRecord.amount)}*\n🕒 *Time:* _${timeInfo.fullDateTime}_`,
          { parse_mode: "Markdown", ...getKeyboardForChat(wdRecord.chat_id) },
        )
        .catch(() => {}),
      updateSingleWithdrawCardMessage(
        ADMIN_ID,
        query.message.message_id,
        withdrawalId,
      ),
    ]);
    return;
  }
});

// Messages (শুধুমাত্র Private Chat)
bot.on("message", async (msg) => {
  if (!isPrivateChat(msg)) return;

  const chatId = msg.chat.id;
  const text = msg.text;
  const hasPhoto = Array.isArray(msg.photo) && msg.photo.length > 0;
  const isForwarded = Boolean(
    msg.forward_date || msg.forward_from || msg.forward_from_chat,
  );

  if (typeof text === "string" && text.startsWith("/")) return;
  if (!text && !hasPhoto && !isForwarded) return;

  if (Number(chatId) !== Number(ADMIN_ID)) {
    const joinCheck = await checkUserJoinedAllRequired(chatId);
    if (!joinCheck.ok) {
      return sendForceJoinPrompt(chatId, joinCheck.missing);
    }
  }

  const currentState = await getUserState(chatId);
  const tgName = getTelegramFullName(msg.from);
  const kb = getKeyboardForChat(chatId);

  if (text === "🌍 Capacity") {
    return sendCountryCapacityOverview(chatId);
  }

  if (Number(chatId) === Number(ADMIN_ID) && text === "📊 Admin Dashboard") {
    return sendAdminDashboardMenu(chatId);
  }

  if (
    Number(chatId) === Number(ADMIN_ID) &&
    currentState &&
    currentState.step === "ADMIN_AWAITING_BROADCAST_MSG"
  ) {
    await upsertUserState(ADMIN_ID, { step: "VERIFIED" });
    return executeBroadcastPayload(ADMIN_ID, msg);
  }

  if (!text) return;

  if (
    Number(chatId) === Number(ADMIN_ID) &&
    currentState &&
    currentState.step === "ADMIN_AWAITING_COUNTRY_ADD"
  ) {
    const parsed = parseFlagAndCountry(text);
    if (!parsed.ok) {
      return sendInstant(ADMIN_ID, parsed.error, kb);
    }

    const { data: existingCountry, error: findErr } = await supabase
      .from("country_capacities")
      .select("id")
      .eq("country_name", parsed.country_name)
      .maybeSingle();

    let saveError = findErr;

    if (!saveError && existingCountry?.id) {
      const { error: updErr } = await supabase
        .from("country_capacities")
        .update({
          flag: parsed.flag,
          is_active: true,
          updated_at: new Date().toISOString(),
        })
        .eq("id", existingCountry.id);
      saveError = updErr;
    } else if (!saveError) {
      const { error: insErr } = await supabase
        .from("country_capacities")
        .insert([
          {
            flag: parsed.flag,
            country_name: parsed.country_name,
            rate: 0,
            new_rate: 0,
            spam_rate: 0,
            total_capacity: 0,
            is_active: true,
            updated_at: new Date().toISOString(),
          },
        ]);
      saveError = insErr;
    }

    cachedCountries = null;
    await upsertUserState(ADMIN_ID, { step: "VERIFIED" });

    if (saveError) {
      console.error("Country Add Error:", saveError);
      return sendInstant(
        ADMIN_ID,
        `❌ দেশ যুক্ত করা যায়নি: \`${saveError.message || "DB Error"}\``,
        kb,
      );
    }

    await sendInstant(
      ADMIN_ID,
      `✅ *${toStylishTitle("Country Added")}*\n━━━━━━━━━━━━━━━━━━━━\n${parsed.flag} *${escapeMarkdownText(parsed.country_name)}*\n\nএখন *🌍 Capacity* চেপে দেশের নামে চাপ দিয়ে Free, New, Spam ও Capacity দিন।`,
      kb,
    );
    return sendCountryButtonsList(ADMIN_ID);
  }

  if (
    Number(chatId) === Number(ADMIN_ID) &&
    currentState &&
    currentState.step === "ADMIN_AWAITING_COUNTRY_CAP"
  ) {
    const parsed = parseRateNewSpamCapacity(text);
    const countryId = Number(currentState.active_report_id);

    if (!parsed.ok) {
      return sendInstant(ADMIN_ID, parsed.error, kb);
    }

    if (countryId) {
      const { data: updated } = await supabase
        .from("country_capacities")
        .update({
          rate: parsed.rate,
          new_rate: parsed.new_rate,
          spam_rate: parsed.spam_rate,
          total_capacity: parsed.total_capacity,
          updated_at: new Date().toISOString(),
        })
        .eq("id", countryId)
        .select()
        .maybeSingle();

      cachedCountries = null;
      await upsertUserState(ADMIN_ID, {
        step: "VERIFIED",
        active_report_id: null,
      });

      if (updated) {
        return sendInstant(
          ADMIN_ID,
          `✅ *${toStylishTitle("Updated")}*\n━━━━━━━━━━━━━━━━━━━━\n${formatCountryLine(updated)}`,
          kb,
        );
      }
    }

    await upsertUserState(ADMIN_ID, {
      step: "VERIFIED",
      active_report_id: null,
    });
    return sendCountryButtonsList(ADMIN_ID);
  }

  if (
    Number(chatId) === Number(ADMIN_ID) &&
    currentState &&
    currentState.step === "ADMIN_AWAITING_PENDING_SEARCH"
  ) {
    await upsertUserState(ADMIN_ID, { step: "VERIFIED" });
    return sendPendingNumbersList(ADMIN_ID, text.trim(), null);
  }

  if (
    Number(chatId) === Number(ADMIN_ID) &&
    currentState &&
    currentState.step === "ADMIN_AWAITING_USER_INFO_ID"
  ) {
    await upsertUserState(ADMIN_ID, { step: "VERIFIED" });
    return sendUserInfoCard(ADMIN_ID, text.trim());
  }

  if (
    Number(chatId) === Number(ADMIN_ID) &&
    currentState &&
    currentState.step === "ADMIN_AWAITING_WORK_RATE"
  ) {
    const parsedRate = Number(text.trim());
    if (isNaN(parsedRate) || parsedRate < 0) {
      return sendInstant(
        ADMIN_ID,
        "❌ অনুগ্রহ করে সঠিক সংখ্যায় রেট লিখুন।",
        kb,
      );
    }
    const ok = await setUserWorkRate(parsedRate);
    await upsertUserState(ADMIN_ID, { step: "VERIFIED" });
    return sendInstant(
      ADMIN_ID,
      ok
        ? `✅ *${toStylishTitle("Account Rate Updated")}*\n━━━━━━━━━━━━━━━━━━━━\nনতুন Account Rate: *${formatAmount(parsedRate)}* per count.`
        : "❌ রেট সংরক্ষণ করা যায়নি।",
      kb,
    );
  }

  if (
    Number(chatId) === Number(ADMIN_ID) &&
    currentState &&
    currentState.step === "ADMIN_AWAITING_VERIFY_SEC"
  ) {
    const parsedSec = Math.round(Number(text.trim()));
    if (isNaN(parsedSec) || parsedSec <= 0) {
      return sendInstant(
        ADMIN_ID,
        "❌ অনুগ্রহ করে ০-এর বড় সঠিক সেকেন্ড লিখুন (যেমন: `600` বা `400`)।",
        kb,
      );
    }
    const ok = await setVerifySeconds(parsedSec);
    await upsertUserState(ADMIN_ID, { step: "VERIFIED" });
    return sendInstant(
      ADMIN_ID,
      ok
        ? `✅ *${toStylishTitle("Verify Seconds Updated")}*\n━━━━━━━━━━━━━━━━━━━━\nএখন থেকে অ্যাকাউন্ট Success করার পর ইউজারকে *${parsedSec}s* অপেক্ষা করতে হবে।`
        : "❌ Verify Seconds সংরক্ষণ করা যায়নি।",
      kb,
    );
  }

  if (
    Number(chatId) === Number(ADMIN_ID) &&
    currentState &&
    currentState.step === "ADMIN_AWAITING_HOLD_HOURS"
  ) {
    const parsedHours = Number(text.trim());
    if (isNaN(parsedHours) || parsedHours <= 0) {
      return sendInstant(
        ADMIN_ID,
        "❌ অনুগ্রহ করে ০-এর বড় সঠিক ঘণ্টা লিখুন।",
        kb,
      );
    }
    const ok = await setHoldHours(parsedHours);
    await upsertUserState(ADMIN_ID, { step: "VERIFIED" });
    return sendInstant(
      ADMIN_ID,
      ok
        ? `✅ *${toStylishTitle("Hold Hours Updated")}*\n━━━━━━━━━━━━━━━━━━━━\nএখন থেকে অনুমোদনের পর *${formatNumberValue(parsedHours)}* ঘণ্টা পেন্ডিং হিসেবে দেখানো হবে।`
        : "❌ Hold Hours সংরক্ষণ করা যায়নি।",
      kb,
    );
  }

  if (text === "💸 Withdraw") {
    const isOpen = await getWithdrawSystemEnabled();
    if (!isOpen) {
      return sendWithdrawClosedNotice(chatId);
    }

    const [walletSummary, pending26hInfo, holdHours] = await Promise.all([
      getUserWalletSummary(chatId, currentState),
      getPending26hInfo(chatId),
      getHoldHours(),
    ]);

    const availCount = walletSummary.availCount;
    const balance = walletSummary.walletBalance;
    const lastPaymentText =
      currentState?.last_payment_status || "No payment yet";

    return sendInstant(
      chatId,
      `💸 *${toStylishTitle("Withdraw Wallet")}*\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `• *Available Count:* *${availCount}*\n` +
        `• *${formatNumberValue(holdHours)}h Pending Count:* *${pending26hInfo.count}* (*${pending26hInfo.remainingText}*)\n` +
        `• *Wallet Balance:* *${formatAmount(balance)}*\n\n` +
        `📌 *Last Payment:* _${escapeMarkdownText(lastPaymentText)}_`,
      {
        reply_markup: {
          inline_keyboard: [
            [
              { text: "💸 Withdraw Now", callback_data: "wd_start" },
              { text: "📜 Withdraw History", callback_data: "wd_history" },
            ],
          ],
        },
      },
    );
  }

  if (currentState && currentState.step === "AWAITING_BINANCE_ID") {
    const isOpen = await getWithdrawSystemEnabled();
    if (!isOpen) {
      await upsertUserState(chatId, { step: "VERIFIED" });
      return sendWithdrawClosedNotice(chatId);
    }

    const binanceId = text.trim();
    if (!binanceId || binanceId.length < 2) {
      return sendInstant(
        chatId,
        "❌ অনুগ্রহ করে সঠিক *Binance User / Pay ID* প্রদান করুন।",
        kb,
      );
    }

    const walletSummary = await getUserWalletSummary(chatId, currentState);
    const availCount = walletSummary.availCount;
    const totalAmount = walletSummary.walletBalance;

    if (availCount <= 0 || totalAmount <= 0) {
      await upsertUserState(chatId, { step: "VERIFIED" });
      return sendInstant(
        chatId,
        "⚠️ বর্তমানে উইথড্র করার মতো কোনো উপলব্ধ ব্যালেন্স নেই।",
        kb,
      );
    }

    const timeInfo = getDhakaTimeInfo();
    const usernameDisplay = msg.from?.username
      ? `@${msg.from.username}`
      : "Not set";
    const displayName = currentState.full_name || tgName;

    const unlinkedSuccessReports = walletSummary.unlinkedReports || [];
    const datesSet = new Set();
    for (const r of unlinkedSuccessReports) {
      datesSet.add(resolveRowDateAndMonth(r).dateKey);
    }
    const reportDatesStr =
      Array.from(datesSet).sort().join(", ") || timeInfo.reportDate;

    const { data: createdWd, error: wdErr } = await supabase
      .from("withdrawals")
      .insert([
        {
          chat_id: chatId,
          full_name: displayName,
          username: usernameDisplay,
          payment_method: "Binance",
          binance_id: binanceId,
          count_used: availCount,
          rate_used:
            availCount > 0 ? Number((totalAmount / availCount).toFixed(4)) : 0,
          amount: totalAmount,
          report_dates: reportDatesStr,
          status: "PENDING",
          created_date: timeInfo.reportDate,
          created_at_dhaka: timeInfo.fullDateTime,
        },
      ])
      .select("id")
      .single();

    if (wdErr || !createdWd) {
      return sendInstant(chatId, "❌ উইথড্র অনুরোধটি জমা দেওয়া যায়নি।", kb);
    }

    await Promise.all([
      unlinkedSuccessReports.length > 0
        ? supabase
            .from("user_reports")
            .update({ withdrawal_id: createdWd.id })
            .in(
              "id",
              unlinkedSuccessReports.map((r) => r.id),
            )
        : Promise.resolve(),
      upsertUserState(chatId, {
        step: "VERIFIED",
        withdrawable_count: 0,
        wallet_balance: 0,
        last_payment_status: "Withdraw Pending",
      }),
      sendInstant(
        chatId,
        `⏳ *${toStylishTitle("Withdraw Request Submitted")}*\n━━━━━━━━━━━━━━━━━━━━\n🟡 *Method:* *Binance*\n🆔 *Binance User:* \`${escapeMarkdownText(binanceId)}\`\n🔢 *Count:* *${availCount}*\n💰 *Amount:* *${formatAmount(totalAmount)}*\n🕒 *Time:* _${timeInfo.fullDateTime}_\n\n_আপনার উইথড্র অনুরোধটি যাচাইয়ের জন্য গ্রহণ করা হয়েছে। পেমেন্ট সম্পন্ন হলে আপনাকে জানিয়ে দেওয়া হবে।_`,
        kb,
      ),
      bot.sendMessage(
        ADMIN_ID,
        `💸 *${toStylishTitle("New Withdraw Request")}*\n━━━━━━━━━━━━━━━━━━━━\n🆔 *Withdraw ID:* \`${createdWd.id}\`\n👤 *Name:* *${escapeMarkdownText(displayName)}*\n🔹 *Username:* ${escapeMarkdownText(usernameDisplay)}\n🆔 *TG ID:* \`${chatId}\`\n🟡 *Method:* *Binance*\n🆔 *Binance User:* \`${escapeMarkdownText(binanceId)}\`\n🔢 *Count:* *${availCount}*  ·  💰 *Amount:* *${formatAmount(totalAmount)}*\n📅 *Dates:* ${escapeMarkdownText(reportDatesStr)}\n🕒 *Time:* _${timeInfo.fullDateTime}_`,
        {
          parse_mode: "Markdown",
          reply_markup: {
            inline_keyboard: [
              [
                {
                  text: "✅ Success",
                  callback_data: `wd_approve_${createdWd.id}`,
                },
                {
                  text: "❌ Reject",
                  callback_data: `wd_reject_${createdWd.id}`,
                },
              ],
            ],
          },
        },
      ),
    ]);
    return;
  }

  if (text === "👤 Profile") {
    const timeInfo = getDhakaTimeInfo();
    const usernameDisplay = msg.from?.username
      ? `@${msg.from.username}`
      : "Not set";
    const displayName = currentState?.full_name || tgName;

    const [holdHours, pending26hInfo, walletSummary, successRes] =
      await Promise.all([
        getHoldHours(),
        getPending26hInfo(chatId),
        getUserWalletSummary(chatId, currentState),
        supabase
          .from("user_reports")
          .select("report_date, report_month, created_at")
          .eq("chat_id", chatId)
          .eq("status", "DIGIT_SUCCESS"),
      ]);

    let todaySuccessCount = 0;
    let monthlySuccessCount = 0;

    for (const r of successRes.data || []) {
      const { dateKey, monthKey } = resolveRowDateAndMonth(r);
      if (dateKey === timeInfo.reportDate) todaySuccessCount += 1;
      if (monthKey === timeInfo.reportMonth) monthlySuccessCount += 1;
    }

    return sendInstant(
      chatId,
      `👤 *${toStylishTitle("User Profile")}*\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `• *Name:* *${escapeMarkdownText(displayName)}*\n` +
        `• *Username:* ${escapeMarkdownText(usernameDisplay)}\n` +
        `• *User ID:* \`${chatId}\`\n\n` +
        `📈 *${toStylishTitle("Statistics")}*\n` +
        `• *Today Success:* *${todaySuccessCount}*\n` +
        `• *Monthly Success:* *${monthlySuccessCount}*\n` +
        `• *Active Success:* *${Number(currentState?.success_count || 0)}*\n` +
        `• *New Balance:* *${formatAmount(Number(currentState?.new_balance || 0))}*\n` +
        `• *Wallet Balance:* *${formatAmount(walletSummary.walletBalance)}*\n` +
        `• *${formatNumberValue(holdHours)}h Pending:* *${pending26hInfo.count}*\n` +
        `• *Estimated Time:* *${pending26hInfo.remainingText}*`,
      kb,
    );
  }

  if (text === "📊 Report Check") {
    const timeInfo = getDhakaTimeInfo();
    const prevMonthKey = getPreviousMonthKey(timeInfo.reportMonth);
    const isAdminUser = Number(chatId) === Number(ADMIN_ID);

    const keyboardRows = [
      [
        { text: "📅 Daily Report", callback_data: "rep_daily" },
        {
          text: `🗓️ Month (${timeInfo.reportMonth})`,
          callback_data: "rep_curmonth",
        },
      ],
      [
        {
          text: `⏪ Previous Month (${prevMonthKey})`,
          callback_data: "rep_prevmonth",
        },
      ],
    ];

    if (isAdminUser) {
      keyboardRows.push([
        {
          text: "⏳ All Pending (48h) & Frozen",
          callback_data: "rep_all_pending",
        },
      ]);
    }

    return sendInstant(
      chatId,
      `📊 *${toStylishTitle("Report Check")}*\n━━━━━━━━━━━━━━━━━━━━\n_আপনার রিপোর্ট দেখার জন্য নির্দিষ্ট সময়কাল নির্বাচন করুন:_`,
      {
        reply_markup: {
          inline_keyboard: keyboardRows,
        },
      },
    );
  }

  // ইউজার ডিজিট/OTP পাঠালে
  if (currentState && currentState.step === "AWAITING_SECRET_DIGIT") {
    if (Number(chatId) !== Number(ADMIN_ID)) {
      const botActive = await getBotActiveStatus(true);
      if (!botActive) {
        return sendBotMaintenanceNotice(chatId);
      }
    }

    let targetNumber = currentState.active_report_number || "N/A";
    const reportId = currentState.active_report_id;
    const reporterName = currentState.full_name || tgName;
    const digitNumber = text.trim();

    if (msg.reply_to_message && msg.reply_to_message.text) {
      const match = msg.reply_to_message.text.match(
        /Number:\s*`?([0-9+\-\s()]+)`?/i,
      );
      if (match && match[1]) targetNumber = match[1].trim();
    }

    await Promise.all([
      reportId
        ? updateReportById(reportId, {
            digit_code: digitNumber,
            status: "DIGIT_RECEIVED",
          })
        : Promise.resolve(),
      upsertUserState(chatId, {
        step: "VERIFIED",
        active_report_id: reportId || null,
        active_report_number: targetNumber,
      }),
      sendInstant(
        chatId,
        `✅ *${toStylishTitle("Digit Submitted")}*\n━━━━━━━━━━━━━━━━━━━━\n📱 *Number:* \`${targetNumber}\`\n🔢 *Digit:* \`${escapeMarkdownText(digitNumber)}\`\n_আপনার ডিজিটটি গ্রহণ করা হয়েছে। অনুগ্রহ করে যাচাইয়ের জন্য অপেক্ষা করুন।_`,
        kb,
      ),
      bot.sendMessage(
        ADMIN_ID,
        `🔐 *${toStylishTitle("Digit Submitted")}*\n` +
          `━━━━━━━━━━━━━━━━━━━━\n` +
          `👤 *Name:* *${escapeMarkdownText(reporterName)}*\n` +
          `🆔 *TG ID:* \`${chatId}\`` +
          `${highlightNumberBlock(targetNumber)}` +
          `🔢 *Digit:* \`${escapeMarkdownText(digitNumber)}\``,
        {
          parse_mode: "Markdown",
          reply_markup: {
            inline_keyboard: [
              [
                {
                  text: "✅ Success",
                  callback_data: `digitsuccess_${reportId}_${chatId}`,
                },
                {
                  text: "❌ Reject",
                  callback_data: `digitreject_${reportId}_${chatId}`,
                },
              ],
            ],
          },
        },
      ),
    ]);
    return;
  }

  // ভেরিফাইড ইউজার সরাসরি মেসেজে নম্বর পাঠালে সেটি রিপোর্ট হিসেবে গ্রহণ করবে
  const reporterName = currentState?.full_name || tgName;

  if (isValidNumberInput(text)) {
    if (Number(chatId) !== Number(ADMIN_ID)) {
      const botActive = await getBotActiveStatus(true);
      if (!botActive) {
        return sendBotMaintenanceNotice(chatId);
      }
    }
    await handleDirectReportSubmission(chatId, text.trim(), reporterName, kb);
  } else {
    const botActive = await getBotActiveStatus(false);
    const infoFooter = botActive
      ? `Send your *Number* directly to submit a report.`
      : `Bot is under maintenance. Please try again later.`;

    await sendInstant(chatId, `🔢 *Direct Report*\n${infoFooter}`, kb);
  }
});

console.log("Bot is running in Fast Mode...");
