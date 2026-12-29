// Ducklog 观影同步插件（FBZ http 运行时，零依赖 ESM，Node 20+）
// 职责：把 FBZ 的播放生命周期与「标记已看」转发到 Ducklog（Trakt API v2 兼容）
import http from "node:http";
import crypto from "node:crypto";

const PLUGIN_ID = "duck.sync.ducklog";
const VERSION = "1.2.18";
const DEFAULT_API_DOMAIN = "https://ducklog-api.feifeiduck.cn";
const DEFAULT_AUTH_DOMAIN = "https://ducklog.feifeiduck.cn";
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const KV_STATE_KEY = "duck.state";
// 进程内状态镜像：协调「后台试跑」（无宿主令牌，不能读写 KV）与「定时任务」（可写 KV）
let memState = {};
// 单次外呼上限 & 单个 hook 的总时间预算：宿主 PLUGIN_TIMEOUT_MS 默认 5000ms，
// 预算必须明显低于它，否则宿主会判 “plugin execution timed out” 并重试，弱机（low 内存档）
// 上会把 DB 连接池与内存一起拖垮
const UPSTREAM_TIMEOUT_MS = 4500;
const HOOK_BUDGET_MS = 4200;
const TOKEN_REFRESH_AHEAD_MS = 10 * 60 * 1000;
// 定时任务改成 1 分钟后不能每分钟都去 Ducklog 校验令牌，这里做最小间隔
const TOKEN_VERIFY_INTERVAL_MS = 30 * 60 * 1000;
// 通知频道兜底：宿主按 channel 匹配通知目标，留空会报「no enabled global notification targets」，
// 配对码就只剩后端日志可见。默认走 playback.all，失败再退回全局。
const FALLBACK_NOTIFY_CHANNEL = "playback.all";

const DEFAULTS = {
  scrobble_enabled: true,
  history_on_played: true,
  progress_throttle_minutes: 10,
  history_dedupe_minutes: 1440,
  // 没单独绑定 Ducklog 账号的用户：true=沿用默认账号（现状），false=跳过不记
  unmapped_use_default: true,
  // 首次看到未配对用户时自动为其取配对码（默认关闭，由管理员在配置页打开）
  auto_pair_new_users: false,
};

// ---------- 与 Ducklog 语义对齐的常量 ----------
// 文档（/developers → Scrobble）：/scrobble/stop 进度达到账号「播放完成阈值」（默认 80%，Ducklog 网页设置可改）
// 时服务端自动记一条观看历史；同一集随后还会收到 FBZ 的 user.item.played，再 POST /sync/history
// 就会出现两条一模一样的历史。响应 JSON 的 action = "scrobble" 表示已记观看、"pause" 表示未达阈值。
const FALLBACK_WATCHED_THRESHOLD = 80;
// FBZ 同一次结束会先后派发 playback.stopped 与 playback.scrobble（载荷没有 action 字段），
// 两条都会走到 stop scrobble：短窗口内同一集只放行一次。
const STOP_DEDUPE_MS = 15 * 1000;
// 结束播放时 stopped（→ /scrobble/stop）与 user.item.played 只差几十毫秒：
// 写 /sync/history 前先等同一集的 stop 落定，避免对方已经记过还再写一条。
const STOP_SETTLE_MS = 1500;
// 设备码授权防刷：异常轮询后的换码退避，以及同一条通知的最短重复间隔
const DEVICE_RENEW_BACKOFF_MS = 5 * 60 * 1000;
const NOTIFY_DEDUPE_MS = 60 * 60 * 1000;
// 自动取码的用户如果没在有效期内输码，最多每 30 分钟再补一枚，避免刷通知
const AUTO_PAIR_RETRY_MS = 30 * 60 * 1000;

// ---------- 小工具 ----------
const trimSlash = (v) => String(v || "").replace(/\/+$/, "");
const asInt = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : null;
};
const clampPercent = (n) => Math.min(100, Math.max(0, Math.round(Number(n) * 10) / 10));
const firstOf = (...vals) => {
  for (const v of vals) if (v !== undefined && v !== null && v !== "") return v;
  return undefined;
};
const logWarn = (...args) => console.error("[ducklog-sync]", ...args);
const shortText = (t) => String(t || "").slice(0, 200);
// 结构化状态日志：FBZ 后端日志里直接可读（stdout 一行一条）
const compact = (obj, max = 600) => {
  let s;
  try {
    s = JSON.stringify(obj);
  } catch {
    s = String(obj);
  }
  return s && s.length > max ? `${s.slice(0, max)}…` : s;
};
const logStatus = (tag, data) => console.log(`[ducklog-sync] ${tag} ${compact(data)}`);

// 本轮 hook 剩余时间预算（ms）；ctx.deadline 在 server 分发时写入
function deadlineLeft(ctx) {
  if (!ctx || !ctx.deadline) return Infinity;
  return ctx.deadline - Date.now();
}
function budgetTimeout(ctx, cap) {
  const left = deadlineLeft(ctx);
  if (left <= 50) return 0;
  return Math.max(50, Math.min(cap, left));
}

const apiBase = (cfg) => trimSlash(cfg.api_domain || DEFAULT_API_DOMAIN);
const authBase = (cfg) => trimSlash(cfg.auth_domain || DEFAULT_AUTH_DOMAIN);

// 宿主地址：优先配置，其次派发请求头，最后环境变量
const HOST_ENV_KEYS = ["FBZ_BASE_URL", "FBZ_HOST_BASE", "FBZ_HOST_URL", "FBZ_API_BASE_URL", "FBZ_PUBLIC_URL"];
// 受托管模式（manifest.exec）下宿主用 FBZ_API_HOST=0.0.0.0 拼的 base 不能直接当目标地址拨号：
// 0.0.0.0 / :: 是监听地址，转成 127.0.0.1 再访问（FBZ 在本机同一容器里）
function normalizeHostBase(raw) {
  try {
    const u = new URL(String(raw));
    if (u.hostname === "0.0.0.0" || u.hostname === "[::]" || u.hostname === "::") u.hostname = "127.0.0.1";
    return u.toString().replace(/\/+$/, "");
  } catch {
    return String(raw);
  }
}

function resolveHostBase(cfg, headers) {
  const fromCfg = trimSlash(cfg.fbz_base_url || "");
  if (fromCfg) return fromCfg;
  const hdr = firstOf(headers?.["x-fbz-host-base-url"], headers?.["x-fbz-host-base"], headers?.["x-fbz-base-url"]);
  if (hdr && /^https?:\/\//i.test(String(hdr))) return trimSlash(normalizeHostBase(hdr));
  for (const key of HOST_ENV_KEYS) {
    const v = process.env[key];
    if (v && /^https?:\/\//i.test(v)) return trimSlash(v);
  }
  const port = firstOf(process.env.FBZ_HTTP_PORT, process.env.FBZ_PORT);
  if (port) return `http://127.0.0.1:${port}`;
  return "";
}

// ---------- 宿主 Host API ----------
async function hostFetch(ctx, path, init = {}) {
  if (!ctx.hostBase) throw new Error("未配置 FBZ 地址，无法调用宿主 Host API");
  if (!ctx.hostToken) throw new Error("缺少 X-FBZ-Plugin-Token，宿主未签发执行令牌");
  const tmo = budgetTimeout(ctx, UPSTREAM_TIMEOUT_MS);
  if (!tmo) throw new Error("deadline_exceeded");
  const res = await fetch(`${ctx.hostBase}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      "X-FBZ-Plugin-Token": ctx.hostToken,
      ...(init.headers || {}),
    },
    signal: AbortSignal.timeout(tmo),
  });
  const text = await res.text();
  if (!res.ok) {
    if (init.allow404 && res.status === 404) return null;
    throw new Error(`Host API ${path} 返回 ${res.status}: ${shortText(text)}`);
  }
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function kvGet(ctx, key) {
  if (!ctx.hostToken) return null;
  try {
    const body = await hostFetch(ctx, `/api/plugin/kv/${encodeURIComponent(key)}`, { allow404: true });
    if (body == null) return null;
    if (typeof body === "object" && "value" in body) return body.value;
    return body;
  } catch (err) {
    logWarn("读取 KV 失败", key, err.message);
    return null;
  }
}

async function kvPut(ctx, key, value) {
  if (ctx.readOnly) return false;
  if (!ctx.hostToken) return false;
  try {
    await hostFetch(ctx, `/api/plugin/kv/${encodeURIComponent(key)}`, {
      method: "PUT",
      body: JSON.stringify({ value }),
    });
    return true;
  } catch (err) {
    logWarn("写入 KV 失败", key, err.message);
    return false;
  }
}

// 发一条插件通知；频道按「配置 → playback.all → 全局」依次尝试
// 后台「通知请求」页 (/admin/notification-requests) 会留下每条消息，配对码因此可从前台看到
async function notify(ctx, title, message, level = "info") {
  if (ctx.readOnly) return false;
  // 后台试跑没有宿主执行令牌：通知接口不可用，跳过即可，避免刷失败日志
  if (!ctx.hostToken) return false;
  const preferred = String(ctx.config.notify_channel || "").trim();
  const channels = preferred ? [preferred] : [FALLBACK_NOTIFY_CHANNEL, ""];
  let lastError = "";
  for (const channel of channels) {
    const body = { title, message, level };
    if (channel) body.channel = channel;
    try {
      await hostFetch(ctx, "/api/plugin/notifications", { method: "POST", body: JSON.stringify(body) });
      logStatus("notify.sent", { channel: channel || "(global)", title });
      return true;
    } catch (err) {
      lastError = String(err.message || "");
      // 宿主两种措辞：no enabled global notification targets / no enabled notification targets for channel `x`
      if (!lastError.includes("notification targets")) {
        logWarn("通知发送失败", lastError);
        return false;
      }
    }
  }
  logStatus("notify.skipped", {
    reason: "宿主没有匹配该频道的启用通知目标，配对码请看后端日志或 Hook 试跑",
    tried: channels.map((c) => c || "(global)"),
    error: lastError.slice(0, 160),
  });
  return false;
}

// 同一条通知的最小间隔去重：诊断包里 0.2.57 实例每分钟推一条配对码通知，
// 这里按 key 记在 KV state 里，窗口内重复的直接跳过。
async function notifyOnce(ctx, state, key, ttlMs, title, message, level = "info") {
  const seen = state.notify_seen && typeof state.notify_seen === "object" ? { ...state.notify_seen } : {};
  const last = Number(seen[key] || 0);
  if (last && Date.now() - last < ttlMs) {
    logStatus("notify.skipped", { reason: "dedupe", key });
    return false;
  }
  const ok = await notify(ctx, title, message, level);
  if (ok) {
    seen[key] = Date.now();
    // 只留最近 120 条，防止 KV 状态随时间无限膨胀（每轮 tick 都要整份读回）
    const entries = Object.entries(seen);
    if (entries.length > 120) {
      entries.sort((a, b) => Number(b[1]) - Number(a[1]));
      state.notify_seen = Object.fromEntries(entries.slice(0, 60));
    } else {
      state.notify_seen = seen;
    }
    await saveState(ctx, state);
  }
  return ok;
}

// 异步派发信封不携带 config，需要主动向宿主拉取已解密物化的配置
async function fetchHostConfig(ctx) {
  if (!ctx.hostBase || !ctx.hostToken) return null;
  try {
    const body = await hostFetch(ctx, "/api/plugin/config");
    const values = body && typeof body === "object" && body.values ? body.values : body;
    if (!values || typeof values !== "object" || Array.isArray(values)) return null;
    return values;
  } catch (err) {
    logWarn("拉取宿主配置失败", err.message);
    return null;
  }
}

// 把配对码等状态写回插件配置页。
// 插件自身的宿主令牌没有 /api/admin/* 权限，必须用配置里的管理员 API 令牌。
async function writeBackConfig(ctx, patch) {
  const adminToken = String(ctx.config.fbz_admin_token || "").trim();
  if (!adminToken) return { skipped: "no_admin_token" };
  if (!ctx.hostBase) return { skipped: "no_host_base" };
  const url = `${ctx.hostBase}/api/admin/plugins/${PLUGIN_ID}/config`;
  const headers = { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" };
  try {
    // 先读回全部 values 再合并：FBZ 的 PUT 是整体替换，且必填字段缺失会 422
    const cur = await fetch(url, { headers, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });
    if (!cur.ok) {
      logStatus("writeback.failed", { step: "get", status: cur.status, admin_token_len: adminToken.length });
      return { ok: false, status: cur.status };
    }
    const data = await cur.json();
    // admin GET 里 secret 字段是 { secretRef } 占位对象：原样 PUT 回去会覆盖密钥或触发 422，必须剔除
    const clean = {};
    for (const [k, v] of Object.entries(data.values || {})) {
      if (v !== null && typeof v === "object") continue;
      clean[k] = v;
    }
    const values = { ...clean, ...patch };
    const put = await fetch(url, {
      method: "PUT",
      headers,
      body: JSON.stringify({ values, clearSecrets: [] }),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    if (!put.ok) {
      const text = await put.text();
      logStatus("writeback.failed", { step: "put", status: put.status, error: shortText(text) });
      return { ok: false, status: put.status };
    }
    logStatus("writeback.ok", { fields: Object.keys(patch), admin_token_len: adminToken.length });
    return { ok: true };
  } catch (err) {
    logStatus("writeback.failed", { step: "network", error: shortText(err.message) });
    return { ok: false, error: err.message };
  }
}

// ---------- Ducklog HTTP ----------
async function duckFetch(url, { method = "GET", token, clientId, body, ctx } = {}) {
  const tmo = ctx ? budgetTimeout(ctx, UPSTREAM_TIMEOUT_MS) : UPSTREAM_TIMEOUT_MS;
  if (!tmo) return { status: 0, ok: false, json: null, text: "deadline_exceeded" };
  const headers = {
    "trakt-api-key": String(clientId || ""),
    "trakt-api-version": "2",
    "Content-Type": "application/json",
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  let res;
  try {
    res = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(tmo),
    });
  } catch (err) {
    return { status: 0, ok: false, json: null, text: `network_error: ${err.message}` };
  }
  const text = await res.text();
  let json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return { status: res.status, ok: res.ok, json, text };
}

// ---------- 令牌状态 ----------
async function loadState(ctx) {
  const stored = await kvGet(ctx, KV_STATE_KEY);
  const state = typeof stored === "object" && stored !== null ? { ...stored } : {};
  Object.assign(state, memState);
  // 配置里手填的令牌优先，且只在值变化时覆盖，避免每次覆盖自动续期结果
  const cfgAccess = String(ctx.config.access_token || "").trim();
  const cfgRefresh = String(ctx.config.refresh_token || "").trim();
  const cfgRejected = state.config_access_token_rejected;
  if (cfgAccess && cfgAccess !== cfgRejected && cfgAccess !== state.config_access_token && cfgAccess !== state.access_token) {
    state.access_token = cfgAccess;
    state.config_access_token = cfgAccess;
    if (cfgRefresh) state.refresh_token = cfgRefresh;
    state.expires_at = undefined;
  } else if (!state.access_token && cfgAccess && cfgAccess !== cfgRejected) {
    state.access_token = cfgAccess;
  }
  if (!state.refresh_token && cfgRefresh) state.refresh_token = cfgRefresh;
  return state;
}

async function saveState(ctx, state) {
  // 并发请求各自持有旧快照：写回前先对齐更"新"的令牌，别把刚刷新好的令牌覆盖掉
  if (memState && memState.access_token && state.access_token) {
    const memExp = Date.parse(memState.expires_at || 0) || 0;
    const curExp = Date.parse(state.expires_at || 0) || 0;
    if (memExp > curExp) {
      state.access_token = memState.access_token;
      state.refresh_token = memState.refresh_token || state.refresh_token;
      state.expires_at = memState.expires_at;
      state.scope = memState.scope || state.scope;
    }
  }
  if (memState && memState.accounts && typeof memState.accounts === "object") {
    const mine = ensureAccounts(state);
    for (const [k, m] of Object.entries(memState.accounts)) {
      const cur = mine[k];
      if (!cur || typeof cur !== "object") {
        mine[k] = m;
        continue;
      }
      const mExp = Date.parse(m?.expires_at || 0) || 0;
      const cExp = Date.parse(cur.expires_at || 0) || 0;
      if (mExp > cExp) {
        cur.access_token = m.access_token;
        cur.refresh_token = m.refresh_token || cur.refresh_token;
        cur.expires_at = m.expires_at;
        cur.scope = m.scope || cur.scope;
        if (m.needs_reauth !== undefined) cur.needs_reauth = m.needs_reauth;
      }
    }
  }
  state.updated_at = new Date().toISOString();
  memState = { ...state };
  await kvPut(ctx, KV_STATE_KEY, state);
}

function applyToken(state, json) {
  state.access_token = json.access_token;
  if (json.refresh_token) state.refresh_token = json.refresh_token;
  const ttl = Number(json.expires_in) || 86400;
  state.expires_at = new Date(Date.now() + ttl * 1000).toISOString();
  state.obtained_at = new Date().toISOString();
  state.scope = json.scope || state.scope || "public";
}

function tokenPayload(ctx, extra = {}, acct) {
  // 指定账号时可带自己的 Client ID/Secret（Ducklog 一个应用只能绑一个账号时，一人一个应用）
  const clientId = String((acct && acct.client_id) || ctx.config.client_id || "");
  const body = { client_id: clientId, ...extra };
  const secret = (acct && acct.client_secret) || ctx.config.client_secret;
  if (secret) body.client_secret = String(secret);
  return body;
}

function accountClient(ctx, acct) {
  return {
    clientId: String((acct && acct.client_id) || ctx.config.client_id || ""),
    clientSecret: String((acct && acct.client_secret) || ctx.config.client_secret || ""),
  };
}

let refreshPromise = null;

// 采用内存里更新的令牌（并发请求刷新成功后，其它请求共享结果）
function adoptNewerToken(state) {
  if (!memState || !memState.access_token) return false;
  const memExp = Date.parse(memState.expires_at || 0) || 0;
  const curExp = Date.parse(state.expires_at || 0) || 0;
  if (memExp <= curExp) return false;
  state.access_token = memState.access_token;
  state.refresh_token = memState.refresh_token || state.refresh_token;
  state.expires_at = memState.expires_at;
  state.scope = memState.scope || state.scope;
  return true;
}

async function performRefresh(ctx, state) {
  const usedRefresh = state.refresh_token;
  const res = await duckFetch(`${authBase(ctx.config)}/oauth/token`, {
    method: "POST",
    clientId: ctx.config.client_id,
    body: tokenPayload(ctx, { refresh_token: usedRefresh, grant_type: "refresh_token" }),
    ctx,
  });

  if (res.ok && res.json?.access_token) {
    applyToken(state, res.json);
    await saveState(ctx, state);
    logStatus("token.refreshed", {
      expires_at: state.expires_at,
      rotated: Boolean(res.json.refresh_token),
      has_refresh: Boolean(state.refresh_token),
    });
    return true;
  }

  // 网络抖动 / 429 / 5xx：不动令牌，下一轮再试，绝不因此让用户重新授权
  if (res.status === 0 || res.status === 429 || res.status >= 500) {
    logStatus("token.refresh.retry", { status: res.status, error: shortText(res.text) });
    return false;
  }

  if (res.status === 400 || res.status === 401 || res.status === 403) {
    // 并发场景下同一个 refresh_token 可能刚被别的请求换过（Ducklog 有 60 秒重放窗口）
    const latest = await kvGet(ctx, KV_STATE_KEY);
    const latestToken = latest && typeof latest === "object" ? latest.access_token : null;
    const latestExp = latest && latest.expires_at ? Date.parse(latest.expires_at) || 0 : 0;
    if (latestToken && latestToken !== state.access_token && latestExp > Date.now() + 60 * 1000) {
      state.access_token = latestToken;
      state.refresh_token = (latest && latest.refresh_token) || state.refresh_token;
      state.expires_at = latest.expires_at;
      memState = { ...memState, ...state };
      logStatus("token.refresh.adopted", { source: "kv", expires_at: state.expires_at });
      return true;
    }
    if (adoptNewerToken(state)) {
      logStatus("token.refresh.adopted", { source: "memory", expires_at: state.expires_at });
      return true;
    }
    state.refresh_token = undefined;
    state.access_token = undefined;
    state.expires_at = undefined;
    state.token_error = shortText(res.text);
    state.token_invalid_at = new Date().toISOString();
    await saveState(ctx, state);
    logStatus("token.refresh.failed", { status: res.status, cleared: true });
    await notifyOnce(
      ctx,
      state,
      "refresh_failed",
      NOTIFY_DEDUPE_MS,
      "Ducklog 需要重新授权",
      `刷新令牌已失效（HTTP ${res.status}），下一轮计划任务会自动申请新配对码并推送到这里。`,
      "warning",
    );
    return false;
  }

  logWarn("刷新令牌异常", res.status, shortText(res.text));
  return false;
}

// 单飞：并发事件同时发现令牌快过期时只发一次刷新请求
async function refreshTokens(ctx, state) {
  if (!state.refresh_token) return false;
  if (!refreshPromise) {
    refreshPromise = performRefresh(ctx, state)
      .catch((err) => {
        logWarn("刷新令牌异常", err.message);
        return false;
      })
      .finally(() => {
        refreshPromise = null;
      });
  }
  const ok = await refreshPromise;
  if (ok) adoptNewerToken(state);
  return ok;
}

async function ensureToken(ctx, state) {
  if (!state.access_token) return null;
  const expiresAt = state.expires_at ? Date.parse(state.expires_at) : 0;
  if (expiresAt && expiresAt - Date.now() < TOKEN_REFRESH_AHEAD_MS) {
    await refreshTokens(ctx, state);
  }
  return state.access_token || null;
}

async function apiCall(ctx, state, path, { method = "POST", body } = {}) {
  const token = await ensureToken(ctx, state);
  if (!token) return { status: 0, ok: false, skipped: "no_token", text: "" };
  const send = (tok) =>
    duckFetch(`${apiBase(ctx.config)}${path}`, { method, token: tok, clientId: ctx.config.client_id, body, ctx });

  let res = await send(token);
  if (res.status !== 401) return res;

  if (state.refresh_token && (await refreshTokens(ctx, state))) {
    return send(state.access_token);
  }
  if (!state.refresh_token) {
    // 没有刷新令牌可救：标记失效，下一轮 tick 自动走设备码，不需要人工介入
    state.access_token = undefined;
    state.expires_at = undefined;
    state.token_invalid_at = new Date().toISOString();
    state.token_error = shortText(res.text);
    await saveState(ctx, state);
    logStatus("token.invalid", { path, cleared: true, needs_device_flow: true });
  }
  return res;
}

// ---------- 多用户账号的令牌与 API 调用（与默认账号互不影响） ----------
const accountRefreshInflight = new Map();

async function refreshAccountToken(ctx, state, key, acct) {
  if (!acct?.refresh_token) return false;
  let p = accountRefreshInflight.get(key);
  if (!p) {
    p = (async () => {
      const res = await duckFetch(`${authBase(ctx.config)}/oauth/token`, {
        method: "POST",
        clientId: accountClient(ctx, acct).clientId,
        body: tokenPayload(ctx, { refresh_token: acct.refresh_token, grant_type: "refresh_token" }, acct),
        ctx,
      });
      if (res.ok && res.json?.access_token) {
        applyToken(acct, res.json);
        acct.needs_reauth = false;
        await saveState(ctx, state);
        logStatus("account.token.refreshed", { account: key, expires_at: acct.expires_at });
        return true;
      }
      if (res.status === 0 || res.status === 429 || res.status >= 500) {
        logStatus("account.token.refresh_retry", { account: key, status: res.status });
        return false;
      }
      acct.access_token = undefined;
      acct.expires_at = undefined;
      acct.token_error = shortText(res.text);
      acct.needs_reauth = true;
      acct.token_invalid_at = new Date().toISOString();
      await saveState(ctx, state);
      logStatus("account.token.refresh_failed", { account: key, status: res.status });
      await notifyOnce(
        ctx,
        state,
        `account_reauth:${key}`,
        NOTIFY_DEDUPE_MS,
        `Ducklog 需要重新授权（${accountLabel(state, key)}）`,
        `该用户的刷新令牌已失效（HTTP ${res.status}），请在插件配置的「配对目标用户」填 ${accountLabel(state, key)} 后重新勾选「获取配对码」。`,
        "warning",
      );
      return false;
    })().finally(() => accountRefreshInflight.delete(key));
    accountRefreshInflight.set(key, p);
  }
  return await p;
}

async function ensureAccountToken(ctx, state, key, acct) {
  if (!acct.access_token) return null;
  const exp = acct.expires_at ? Date.parse(acct.expires_at) : 0;
  if (exp && exp - Date.now() < TOKEN_REFRESH_AHEAD_MS) await refreshAccountToken(ctx, state, key, acct);
  return acct.access_token || null;
}

async function accountApiCall(ctx, state, key, acct, path, { method = "POST", body } = {}) {
  const token = await ensureAccountToken(ctx, state, key, acct);
  if (!token) return { status: 0, ok: false, skipped: "account_no_token", text: "" };
  const send = (tok) =>
    duckFetch(`${apiBase(ctx.config)}${path}`, { method, token: tok, clientId: accountClient(ctx, acct).clientId, body, ctx });
  const res = await send(token);
  if (res.status !== 401) return res;
  if (acct.refresh_token && (await refreshAccountToken(ctx, state, key, acct))) {
    return send(acct.access_token);
  }
  acct.access_token = undefined;
  acct.expires_at = undefined;
  acct.needs_reauth = true;
  acct.token_invalid_at = new Date().toISOString();
  acct.token_error = shortText(res.text);
  await saveState(ctx, state);
  logStatus("account.token.invalid", { account: key, path });
  return res;
}

// ---------- 多用户设备码授权 ----------
async function startAccountDevice(ctx, state, key) {
  const acct = ensureAccount(state, key);
  // 可选：该用户专用 Client（留空沿用全局；会一直存到账号记录里，续期/调用都用它）
  const cid = String(ctx.config.pairing_client_id || "").trim();
  const csec = String(ctx.config.pairing_client_secret || "").trim();
  if (cid) acct.client_id = cid;
  if (csec) acct.client_secret = csec;
  const c = accountClient(ctx, acct);
  if (!c.clientId) return { skipped: "missing_client_id" };
  const res = await duckFetch(`${authBase(ctx.config)}/oauth/device/code`, {
    method: "POST",
    clientId: c.clientId,
    body: tokenPayload(ctx, {}, acct),
    ctx,
  });
  if (!res.ok || !res.json?.device_code) {
    logWarn("申请用户设备码失败", key, res.status, shortText(res.text));
    if (acct && !acct.access_token) delete state.accounts[key];
    await saveState(ctx, state);
    return { ok: false, account: key, status: res.status, error: shortText(res.text) };
  }
  const j = res.json;
  const d = {
    device_code: j.device_code,
    user_code: j.user_code,
    verification_url: j.verification_url || `${authBase(ctx.config)}/activate`,
    interval: Number(j.interval) || 5,
    expires_at: new Date(Date.now() + (Number(j.expires_in) || 600) * 1000).toISOString(),
    requested_at: new Date().toISOString(),
  };
  if (!state.account_devices || typeof state.account_devices !== "object") state.account_devices = {};
  state.account_devices[key] = d;
  await saveState(ctx, state);
  await syncPairingFields(ctx, state);
  return await announceAccountDevice(ctx, state, key);
}

async function announceAccountDevice(ctx, state, key) {
  const d = state.account_devices && state.account_devices[key];
  if (!d?.user_code) return { skipped: "no_device_code", account: key };
  const label = accountLabel(state, key);
  console.log(
    `[ducklog-sync] 用户 ${label} 设备码授权：打开 ${d.verification_url} 输入 ${d.user_code} ` +
      `（${Math.max(1, Math.round((Date.parse(d.expires_at) - Date.now()) / 60000))} 分钟内有效）`,
  );
  await notifyOnce(
    ctx,
    state,
    `device_code:${key}:${d.user_code}`,
    NOTIFY_DEDUPE_MS,
    `Ducklog 授权码 ${d.user_code}（${label}）`,
    `FBZ 用户 ${label}：打开 ${d.verification_url} 输入授权码 ${d.user_code}（约 10 分钟内有效），请用该用户自己的 Ducklog 账号登录后输入。`,
    "info",
  );
  return {
    ok: true,
    account: key,
    user: label,
    userCode: d.user_code,
    verificationUrl: d.verification_url,
    expiresAt: d.expires_at,
    hint: `让用户 ${label} 打开 ${d.verification_url} 输入 ${d.user_code}`,
  };
}

async function pollAccountDevice(ctx, state, key) {
  const d = state.account_devices && state.account_devices[key];
  if (!d?.device_code) return { skipped: "no_device_code", account: key };
  const label = accountLabel(state, key);
  const acctExisting = ensureAccount(state, key);
  const c = accountClient(ctx, acctExisting);
  if (Date.parse(d.expires_at) < Date.now()) {
    // 超时未输入：清空该用户的待配对信息（设备码 + 未绑定的账号占位 + 自动配对排队）
    dropPendingAccount(state, key);
    await saveState(ctx, state);
    await syncPairingFields(ctx, state, `${label} 的配对码已过期，已清空待配对信息：重新勾选「① 获取配对码」可再发`);
    return { ok: false, expired: true, account: key, cleared: true };
  }
  const res = await duckFetch(`${authBase(ctx.config)}/oauth/device/token`, {
    method: "POST",
    clientId: c.clientId,
    body: tokenPayload(ctx, { code: d.device_code }, acctExisting),
    ctx,
  });
  if (res.status === 200 && res.json?.access_token) {
    const acct = ensureAccount(state, key);
    applyToken(acct, res.json);
    acct.needs_reauth = false;
    acct.token_error = undefined;
    acct.authorized_at = new Date().toISOString();
    delete state.account_devices[key];
    const me = await duckFetch(`${apiBase(ctx.config)}/users/me?extended=full`, {
      clientId: accountClient(ctx, acct).clientId,
      token: acct.access_token,
      ctx,
    });
    const du = me.json?.username || me.json?.user?.username || null;
    if (du) acct.ducklog_user = du;
    await saveState(ctx, state);
    logStatus("account.device.authorized", { account: key, user: label, ducklog_user: du, expires_at: acct.expires_at });
    await syncPairingFields(ctx, state, `${label} 已授权，令牌到期 ${acct.expires_at || "未知"}`);
    await notifyOnce(
      ctx,
      state,
      `account_authorized:${key}`,
      NOTIFY_DEDUPE_MS,
      `Ducklog 授权成功（${label}）`,
      `FBZ 用户 ${label} 已绑定 Ducklog${du ? `（Ducklog 用户 ${du}）` : ""}，该用户的播放与已看记录会同步到自己的账号。`,
      "success",
    );
    return { ok: true, authorized: true, account: key, user: label, expires_at: acct.expires_at };
  }
  if (res.status === 400) return { ok: true, pending: true, account: key, interval: d.interval };
  const reasonMap = { 404: "设备码无效", 409: "设备码已使用", 410: "设备码已过期", 418: "用户拒绝了授权", 429: "请求过于频繁" };
  const reason = reasonMap[res.status] || "轮询设备码异常";
  if (res.status === 404 || res.status === 409 || res.status === 410 || res.status === 418) {
    dropPendingAccount(state, key);
    await saveState(ctx, state);
    await syncPairingFields(ctx, state, `${label} 授权未完成（${reason}），已清空待配对信息：重新勾选「① 获取配对码」可再发`);
    await notifyOnce(
      ctx,
      state,
      `account_device_failed:${key}:${reason}`,
      NOTIFY_DEDUPE_MS,
      `Ducklog 授权未完成（${label}）`,
      `${reason}，请管理员在配置页重新勾选「获取配对码」。`,
      "warning",
    );
    return { ok: false, account: key, status: res.status, reason };
  }
  logWarn("用户设备码轮询异常", key, res.status, shortText(res.text));
  return { ok: false, account: key, status: res.status, reason, pending: true };
}

function extractProviderIds(source) {
  const ids = firstOf(source?.providerIds, source?.ProviderIds, source?.externalIds, source?.ids) || {};
  if (Array.isArray(ids)) {
    const map = {};
    for (const entry of ids) {
      const key = String(firstOf(entry?.provider, entry?.Provider, entry?.type, entry?.name) || "").toLowerCase();
      if (key) map[key] = firstOf(entry?.externalId, entry?.ExternalId, entry?.id, entry?.value);
    }
    return map;
  }
  return ids;
}

function pickTmdb(ids) {
  if (!ids || typeof ids !== "object") return null;
  for (const key of Object.keys(ids)) {
    if (key.toLowerCase() === "tmdb") {
      const v = asInt(ids[key]);
      if (v) return v;
    }
  }
  return null;
}

function pickShowTmdb(ids, ...extra) {
  if (ids && typeof ids === "object") {
    for (const key of Object.keys(ids)) {
      const k = key.toLowerCase();
      if (["tvshow", "series", "show", "tvseries"].includes(k)) {
        const v = asInt(ids[key]);
        if (v) return v;
      }
    }
  }
  return asInt(firstOf(...extra));
}


// ---------- 条目解析辅助 ----------
const PARENT_ID_KEYS = [
  "parentId", "ParentId", "parent_id", "parentPublicId",
  "seriesId", "SeriesId", "seriesPublicId", "showId", "ShowId",
];
const SEASON_NUM_KEYS = ["seasonNumber", "SeasonNumber", "parentIndexNumber", "ParentIndexNumber"];
const EPISODE_NUM_KEYS = ["episodeNumber", "EpisodeNumber", "indexNumber", "IndexNumber", "EpisodeIndexNumber"];
const RUNTIME_KEYS = ["runtimeTicks", "RunTimeTicks", "runtime_ticks", "durationTicks", "DurationTicks"];

const toTmdb = (v) => {
  const n = Number(String(v == null ? "" : v).replace(/^tmdb[:/]/i, ""));
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : null;
};

const itemTypeOf = (node) =>
  String(firstOf(node && node.itemType, node && node.ItemType, node && node.type, node && node.Type) || "").toLowerCase();

// 时长兜底：优先 ticks，其次秒/毫秒
function pickRuntimeTicks(obj) {
  if (!obj || typeof obj !== "object") return null;
  const direct = asInt(firstOf(...RUNTIME_KEYS.map((k) => obj[k])));
  if (direct) return direct;
  const sec = Number(firstOf(obj.runtime, obj.Runtime, obj.durationSeconds, obj.runtimeSeconds));
  if (Number.isFinite(sec) && sec > 0) return Math.round(sec * 1e7);
  const ms = Number(firstOf(obj.durationMs, obj.duration));
  if (Number.isFinite(ms) && ms > 1000) return Math.round(ms * 1e4);
  return null;
}

// 深度扫 TMDB：宿主不同版本把外部 ID 放在 providerIds / externalIds / ids / 数组 / 单条记录里
function deepTmdb(root, maxDepth = 5) {
  const found = [];
  const seen = new Set();
  const visit = (node, depth, path) => {
    if (!node || typeof node !== "object" || depth > maxDepth || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const entry of node) visit(entry, depth + 1, path);
      return;
    }
    const map = extractProviderIds(node) || {};
    for (const [key, val] of Object.entries(map)) {
      const norm = String(key).toLowerCase().replace(/[\s_-]/g, "");
      if (norm === "tmdb" || norm === "tmdbid" || norm === "themoviedb") {
        const id = toTmdb(val);
        if (id) found.push({ id, path: path.join(".") });
      }
    }
    const provider = String(firstOf(node.provider, node.Provider, node.providerKey) || "").toLowerCase();
    if (provider.includes("tmdb")) {
      const id = toTmdb(firstOf(node.externalId, node.ExternalId, node.external_id, node.id, node.Id, node.value));
      if (id) found.push({ id, path: path.join(".") });
    }
    for (const [key, val] of Object.entries(node)) {
      if (val && typeof val === "object") visit(val, depth + 1, [...path, key]);
    }
  };
  visit(root, 0, []);
  return found;
}

function normalizePlayback(payload = {}) {
  const root = payload;
  const item = firstOf(root.item, root.mediaItem, root.media, root) || {};
  const ids = extractProviderIds(item);
  const typeRaw = String(firstOf(item.itemType, item.ItemType, item.type, root.itemType, root.type) || "").toLowerCase();

  const season = asInt(firstOf(item.seasonNumber, item.SeasonNumber, item.parentIndexNumber, root.seasonNumber, root.season));
  const episode = asInt(firstOf(item.episodeNumber, item.EpisodeNumber, item.indexNumber, root.episodeNumber, root.episode));
  const isEpisode = typeRaw.includes("episode") || (!typeRaw.includes("movie") && Boolean(season && episode));

  return {
    itemId: firstOf(item.id, item.Id, item.itemId, item.ItemId, root.itemId, root.item?.Id),
    // 事件里没有类型线索时留空，交给 enrichFromHost 用宿主条目详情决定 movie / episode
    mediaType: isEpisode ? "episode" : typeRaw ? "movie" : null,
    tmdbId: pickTmdb(ids) || asInt(firstOf(item.tmdbId, item.tmdb_id, root.tmdbId, root.tmdb_id)),
    showTmdbId: pickShowTmdb(
      ids,
      item.seriesTmdbId,
      item.series_tmdb_id,
      item.showTmdbId,
      root.seriesTmdbId,
      root.series_tmdb_id,
      root.showTmdbId,
    ),
    season,
    episode,
    title: firstOf(item.title, item.Name, item.name, root.title, root.itemTitle),
    positionTicks: asInt(firstOf(root.positionTicks, root.PositionTicks, item.positionTicks, item.PositionTicks)),
    runtimeTicks: asInt(firstOf(root.runtimeTicks, root.RunTimeTicks, item.runtimeTicks, item.RunTimeTicks)),
    percentage: Number(firstOf(root.percentage, root.progress, item.percentage)),
  };
}

// 条目详情缓存：同一集的 started/paused/progress/stopped 会反复解析，缓存 30 分钟少打宿主 API
const ITEM_CACHE_TTL_MS = 30 * 60 * 1000;
// 宿主条目详情 JSON 体积不小（含 mediaSources 等），必须硬限条数，否则长期运行内存会一路涨
const ITEM_CACHE_MAX = 200;
const itemCache = new Map();

async function hostItem(ctx, itemId) {
  const key = String(itemId);
  const hit = itemCache.get(key);
  if (hit && hit.exp > Date.now()) return hit.node;
  const node = await hostFetch(ctx, `/api/plugin/items/${encodeURIComponent(key)}`);
  if (node && typeof node === "object") {
    if (itemCache.has(key)) itemCache.delete(key);
    itemCache.set(key, { node, exp: Date.now() + ITEM_CACHE_TTL_MS });
    if (itemCache.size > ITEM_CACHE_MAX) {
      const now = Date.now();
      for (const [k, v] of itemCache) if (v.exp <= now) itemCache.delete(k);
      // 仍然超限就丢最早插入的（Map 迭代按插入顺序）
      while (itemCache.size > ITEM_CACHE_MAX) {
        const first = itemCache.keys().next().value;
        if (first === undefined) break;
        itemCache.delete(first);
      }
    }
  }
  return node;
}

// 真实播放事件通常只带 itemId(UUID)+positionTicks：TMDB、季集、时长全靠宿主条目详情补
async function enrichFromHost(ctx, media) {
  if (!media.itemId) return media;
  const needIds =
    media.mediaType === "episode"
      ? !(media.showTmdbId && media.season && media.episode)
      : !media.tmdbId;
  if (!needIds && media.runtimeTicks) return media;

  try {
    const node = await hostItem(ctx, media.itemId);
    if (!node || typeof node !== "object") return media;

    // 向上找 series：宿主可能只给 parentId，剧集 TMDB 只有顺着 parent 链才拿得到
    const chain = [node];
    let cursor = node;
    for (let level = 0; level < 4; level += 1) {
      const t = itemTypeOf(cursor);
      if (t.includes("series") || t.includes("show") || t.includes("tvshow")) break;
      const parentId = firstOf(...PARENT_ID_KEYS.map((k) => cursor && cursor[k]));
      if (!parentId) break;
      const parent = await hostItem(ctx, parentId);
      if (!parent || typeof parent !== "object") break;
      chain.push(parent);
      cursor = parent;
    }

    const typeRaw = itemTypeOf(node);
    const ancestorSeason = chain.find((n) => itemTypeOf(n).includes("season")) || null;
    const ancestorSeries =
      chain.find((n) => {
        const t = itemTypeOf(n);
        return t.includes("series") || t.includes("show") || t.includes("tvshow");
      }) || null;

    const ownTmdb = (deepTmdb(node)[0] || {}).id || null;
    const ancestorTmdb =
      (ancestorSeries ? (deepTmdb(ancestorSeries)[0] || {}).id : null) ||
      (chain.slice(1).flatMap((n) => deepTmdb(n)).find((hit) => hit && hit.id) || {}).id ||
      null;

    const seasonNum = asInt(
      firstOf(
        ...SEASON_NUM_KEYS.map((k) => node[k]),
        ...(ancestorSeason ? SEASON_NUM_KEYS.map((k) => ancestorSeason[k]) : []),
        ancestorSeason ? firstOf(ancestorSeason.indexNumber, ancestorSeason.IndexNumber) : null,
      ),
    );
    const episodeNum = asInt(firstOf(...EPISODE_NUM_KEYS.map((k) => node[k])));
    const isEpisode =
      typeRaw.includes("episode") || Boolean(seasonNum && episodeNum && !typeRaw.includes("movie"));

    const runtimeTicks =
      media.runtimeTicks ||
      pickRuntimeTicks(node) ||
      chain.slice(1).map((n) => pickRuntimeTicks(n)).find((v) => v) ||
      null;

    const resolved = {
      ...media,
      mediaType: isEpisode ? "episode" : media.mediaType,
      title: media.title || firstOf(node.title, node.name, node.Name),
      season: media.season || seasonNum,
      episode: media.episode || episodeNum,
      runtimeTicks,
      tmdbId: media.tmdbId || (isEpisode ? null : ownTmdb),
      showTmdbId: media.showTmdbId || (isEpisode ? ancestorTmdb : null),
    };
    // 单集自己带 TMDB 却找不到剧集层级：FBZ 里多半存的就是剧集级 TMDB
    if (isEpisode && !resolved.showTmdbId && ownTmdb) resolved.showTmdbId = ownTmdb;

    logStatus("item.resolved", {
      itemId: media.itemId,
      type: resolved.mediaType,
      tmdb: resolved.showTmdbId || resolved.tmdbId || null,
      season: resolved.season || null,
      episode: resolved.episode || null,
      runtime_ticks: resolved.runtimeTicks || null,
      levels: chain.length,
    });
    if (!hasIds(resolved) || !resolved.runtimeTicks) {
      logStatus("item.detail.miss", {
        itemId: media.itemId,
        levels: chain.length,
        types: chain.map((n) => itemTypeOf(n) || "?"),
        keys: Object.keys(node).slice(0, 24),
        tmdb_paths: deepTmdb(node).map((hit) => `${hit.id}@${hit.path || "root"}`).slice(0, 6),
        series_tmdb_paths: ancestorSeries
          ? deepTmdb(ancestorSeries).map((hit) => `${hit.id}@${hit.path || "root"}`).slice(0, 6)
          : [],
      });
    }
    return resolved;
  } catch (err) {
    logWarn("补全条目信息失败", media.itemId, err.message);
    return media;
  }
}

function hasIds(media) {
  if (media.mediaType === "episode") return Boolean(media.showTmdbId && media.season && media.episode);
  return Boolean(media.tmdbId);
}

function computeProgress(media) {
  if (Number.isFinite(media.percentage) && media.percentage > 0) return clampPercent(media.percentage);
  if (media.positionTicks && media.runtimeTicks) {
    return clampPercent((media.positionTicks / media.runtimeTicks) * 100);
  }
  return 0;
}

function buildScrobbleBody(media, progress) {
  const body = {
    progress,
    app_version: VERSION,
    app_date: new Date().toISOString().slice(0, 10),
  };
  if (media.mediaType === "episode") {
    body.show = { ids: { tmdb: media.showTmdbId } };
    if (media.title) body.show.title = media.title;
    body.episode = { season: media.season, number: media.episode };
  } else {
    body.movie = { ids: { tmdb: media.tmdbId } };
    if (media.title) body.movie.title = media.title;
  }
  return body;
}

function buildHistoryBody(media) {
  const watched_at = new Date().toISOString();
  if (media.mediaType === "episode") {
    return {
      shows: [
        {
          ids: { tmdb: media.showTmdbId },
          seasons: [{ number: media.season, episodes: [{ number: media.episode, watched_at }] }],
        },
      ],
    };
  }
  return { movies: [{ ids: { tmdb: media.tmdbId }, watched_at }] };
}

// ---------- 进度上报去抖 ----------
const lastProgressAt = new Map();
// 进程内记住每个条目最后上报过的进度：stop 事件偶尔不带 positionTicks，
// 直接用 0.1 兜底会把 Ducklog 里已有的续播进度覆盖掉（实测 55% → 0.1%）
const lastKnownProgress = new Map();
const progressKeyOf = (media) =>
  `${media.mediaType}:${media.showTmdbId || media.tmdbId}:${media.season || 0}:${media.episode || 0}`;
function rememberProgress(media, progress, scopedKey) {
  const key = scopedKey || progressKeyOf(media);
  lastKnownProgress.set(key, progress);
  if (lastKnownProgress.size > 2000) {
    for (const k of lastKnownProgress.keys()) {
      lastKnownProgress.delete(k);
      if (lastKnownProgress.size <= 1000) break;
    }
  }
}

// 最近一次 stop scrobble 的落地情况：{ at, progress, done, watched }
// watched=true 表示 Ducklog 已经因 /scrobble/stop 达到阈值记了观看（409 = 1 小时内已记过）
const recentStops = new Map();

function beginStop(key, progress) {
  const rec = { at: Date.now(), progress, done: false, watched: false };
  recentStops.set(key, rec);
  if (recentStops.size > 300) {
    for (const [k, v] of recentStops) if (Date.now() - v.at > 10 * 60 * 1000) recentStops.delete(k);
  }
  return rec;
}

// 等同一集的 stop 落定；返回它是否已经让 Ducklog 记了观看（超时返回 false）
async function waitWatchedByStop(key, timeoutMs = STOP_SETTLE_MS) {
  const started = Date.now();
  let rec = recentStops.get(key);
  if (rec && Date.now() - rec.at > 10 * 60 * 1000) rec = null;
  if (rec?.done) return rec.watched;
  while (Date.now() - started < timeoutMs) {
    await new Promise((r) => setTimeout(r, 40));
    rec = recentStops.get(key);
    if (rec?.done) return rec.watched;
  }
  return false;
}
// ---------- 观看历史去重 ----------
// Ducklog 的 /sync/history 不做去重：同一集连点两次「标记已看」会生成两条不同 id 的历史。
// 这里按条目维度加一层窗口缓存，窗口内重复标记直接跳过，避免把历史写脏。
const historySeen = new Map();
let historySeenLoaded = false;
const KV_HISTORY_KEY = "duck.history_seen";

async function loadHistorySeen(ctx) {
  if (historySeenLoaded) return;
  historySeenLoaded = true;
  try {
    const stored = await kvGet(ctx, KV_HISTORY_KEY);
    if (stored && typeof stored === "object") {
      for (const [k, v] of Object.entries(stored)) {
        const ts = Date.parse(v);
        if (Number.isFinite(ts)) historySeen.set(k, ts);
      }
    }
  } catch (err) {
    logWarn("读取历史去重缓存失败", err.message);
  }
}

async function rememberHistory(ctx, key, at) {
  historySeen.set(key, at);
  if (historySeen.size > 2000) {
    const sorted = [...historySeen.entries()].sort((a, b) => a[1] - b[1]);
    for (const [k] of sorted.slice(0, historySeen.size - 1000)) historySeen.delete(k);
  }
  const payload = {};
  for (const [k, ts] of historySeen) payload[k] = new Date(ts).toISOString();
  await kvPut(ctx, KV_HISTORY_KEY, payload);
}

async function shouldSkipHistory(ctx, media, scopedKey) {
  const minutes = Number(ctx.config.history_dedupe_minutes);
  if (!Number.isFinite(minutes) || minutes <= 0) return false;
  await loadHistorySeen(ctx);
  const key = scopedKey || progressKeyOf(media);
  const prev = historySeen.get(key);
  if (!prev) return false;
  return Date.now() - prev < minutes * 60 * 1000;
}

function shouldThrottle(ctx, media, action, scopedKey) {
  if (action !== "progress") return false;
  const minutes = Number(ctx.config.progress_throttle_minutes);
  if (!Number.isFinite(minutes) || minutes <= 0) return false;
  const key = scopedKey || progressKeyOf(media);
  const now = Date.now();
  const prev = lastProgressAt.get(key) || 0;
  if (now - prev < minutes * 60 * 1000) return true;
  lastProgressAt.set(key, now);
  if (lastProgressAt.size > 500) lastProgressAt.clear();
  return false;
}

// ---------- 多用户：按 FBZ 用户各自绑定一个 Ducklog 账号 ----------
// 默认账号继续用 state 顶层字段（兼容老数据）；额外账号存在 state.accounts[key]，
// key = "id:<uuid>"（管理员填用户 ID）或 "name:<小写用户名>"（管理员填用户名）。
const FBZ_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function userTargetKey(raw) {
  const t = String(raw || "").trim();
  if (!t) return "";
  if (FBZ_UUID_RE.test(t)) return `id:${t.toLowerCase()}`;
  return `name:${t.toLowerCase()}`;
}

// 「配对目标用户」可以一次填多个：逗号/空格/换行分隔，去重后排序作为 ack 值
function parsePairingTargets(raw) {
  const keys = String(raw || "")
    .split(/[,，;；\s]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((t) => userTargetKey(t))
    .filter(Boolean);
  return [...new Set(keys)].sort();
}

function ensureAccounts(state) {
  if (!state.accounts || typeof state.accounts !== "object" || Array.isArray(state.accounts)) state.accounts = {};
  return state.accounts;
}

function ensureAccount(state, key) {
  const accounts = ensureAccounts(state);
  let acct = accounts[key];
  if (!acct || typeof acct !== "object") {
    acct = { key, created_at: new Date().toISOString() };
    if (key.startsWith("id:")) acct.user_id = key.slice(3);
    if (key.startsWith("name:")) acct.username = key.slice(5);
    accounts[key] = acct;
  }
  return acct;
}

// 待配对信息清空：设备码超时/失效后，把未拿到令牌的账号占位、待激活设备码、自动配对排队一并删除
function dropPendingAccount(state, key) {
  if (!key) return;
  const acct = state.accounts && state.accounts[key];
  if (acct && !acct.access_token) {
    delete state.accounts[key];
    logStatus("account.pending.cleared", { account: key });
  }
  if (state.account_devices) delete state.account_devices[key];
  if (state.auto_pair_queue) delete state.auto_pair_queue[key];
}

function accountLabel(state, key) {
  if (!key) return "默认账号";
  const a = state.accounts && typeof state.accounts === "object" ? state.accounts[key] : null;
  return String(firstOf(a?.username, a?.ducklog_user, a?.user_id, key.replace(/^(id|name):/, "")));
}

function accountsSummary(state) {
  const accounts = state.accounts && typeof state.accounts === "object" ? Object.entries(state.accounts) : [];
  if (!accounts.length) return "（还没有单独配对的用户）";
  return accounts
    .map(([key, a]) => {
      const name = accountLabel(state, key);
      if (!a || !a.access_token) return `${name}（待配对/需重新配对）`;
      const exp = a.expires_at ? String(a.expires_at).slice(0, 16).replace("T", " ") : "未知";
      return `${name}（到期 ${exp}）`;
    })
    .join("；");
}

function minutesLeft(iso) {
  const ms = Date.parse(iso || 0) - Date.now();
  return Math.max(1, Math.round(ms / 60000));
}

// 配置页「配对码」字段：默认账号与每个待激活用户各一行（多人时不用翻通知也能看到各自的码）
function pairingCodeText(state) {
  const lines = [];
  if (state.device?.user_code) {
    lines.push(`默认账号：${state.device.user_code}（约 ${minutesLeft(state.device.expires_at)} 分钟内有效）`);
  }
  const devs = state.account_devices && typeof state.account_devices === "object" ? state.account_devices : {};
  for (const [key, d] of Object.entries(devs)) {
    if (d?.user_code) lines.push(`${accountLabel(state, key)}：${d.user_code}（约 ${minutesLeft(d.expires_at)} 分钟内有效）`);
  }
  return lines.join("\n");
}

function pairingUrlText(state) {
  if (state.device?.verification_url) return state.device.verification_url;
  const devs = state.account_devices && typeof state.account_devices === "object" ? state.account_devices : {};
  for (const d of Object.values(devs)) if (d?.verification_url) return d.verification_url;
  return "";
}

function pairingStateText(state, note) {
  const parts = [];
  const pending = [];
  if (state.device?.user_code) pending.push(`默认账号 ${state.device.user_code}`);
  const devs = state.account_devices && typeof state.account_devices === "object" ? state.account_devices : {};
  for (const [key, d] of Object.entries(devs)) if (d?.user_code) pending.push(`${accountLabel(state, key)} ${d.user_code}`);
  if (pending.length) parts.push(`待激活 ${pending.length} 个：${pending.join("、")}`);
  const bound = [];
  if (state.access_token) bound.push("默认账号");
  for (const a of accountsBrief(state)) if (a.bound && !a.needs_reauth) bound.push(a.ducklog_user || a.username || a.key);
  if (bound.length) parts.push(`已授权：${bound.join("、")}`);
  if (note) parts.push(note);
  if (!parts.length) parts.push("尚未授权：勾选「① 获取配对码」取码");
  return parts.join("；");
}

// 把配对码 / 激活网址 / 授权状态 / 已绑定用户整体写回配置页
async function syncPairingFields(ctx, state, note) {
  return await writeBackConfig(ctx, {
    pairing_code: pairingCodeText(state),
    pairing_url: pairingUrlText(state),
    pairing_state: pairingStateText(state, note),
    pairing_action: false,
    user_accounts: accountsSummary(state),
  });
}

function accountsBrief(state) {
  const accounts = state.accounts && typeof state.accounts === "object" ? state.accounts : {};
  return Object.entries(accounts).map(([key, a]) => ({
    key,
    user_id: a?.user_id || null,
    username: a?.username || null,
    ducklog_user: a?.ducklog_user || null,
    bound: Boolean(a?.access_token),
    needs_reauth: a?.needs_reauth === true,
    expires_at: a?.expires_at || null,
  }));
}

// 事件里的 FBZ 用户身份（playback.* 与 user.item.played 都带 userId + username）
function eventIdentity(ctx) {
  const r = ctx.request || {};
  const uid = String(firstOf(r.userId, r.UserId, r.user_id, r.user?.id, r.User?.Id) || "").trim();
  const uname = String(firstOf(r.username, r.userName, r.user_name, r.user?.name, r.User?.Name) || "").trim();
  return { uid, uname };
}

function findAccountKey(state, ident) {
  const accounts = state.accounts && typeof state.accounts === "object" ? state.accounts : {};
  if (ident.uid) {
    for (const [key, a] of Object.entries(accounts)) {
      if (!a || typeof a !== "object") continue;
      if (a.user_id === ident.uid || key === `id:${ident.uid.toLowerCase()}`) return key;
    }
  }
  if (ident.uname) {
    const ln = ident.uname.toLowerCase();
    for (const [key, a] of Object.entries(accounts)) {
      if (!a || typeof a !== "object") continue;
      if (String(a.username || "").toLowerCase() === ln || key === `name:${ln}`) return key;
    }
  }
  return null;
}

// 这条事件该走哪个 Ducklog 账号：匹配到已绑定用户就用他自己的；否则按配置走默认账号或跳过。
// 注意：存在“待配对占位”（账号记录但还没有 access_token）时，若「未配对用户同步到默认账号」是开的，
// 必须回落到默认账号继续同步；否则只要自动配对排过队，该用户的播放就会一直被 account_not_bound 丢掉。
function resolveSyncAccount(ctx, state) {
  const ident = eventIdentity(ctx);
  const key = findAccountKey(state, ident);
  if (key) {
    const acct = state.accounts[key];
    if (acct && acct.access_token && acct.needs_reauth !== true) return { key, acct, ident };
    if (ctx.config.unmapped_use_default !== false) {
      return { key: "", acct: null, ident, pendingAccount: key };
    }
    return { key, acct: acct || null, ident };
  }
  if (!ident.uid && !ident.uname) return { key: "", acct: null, ident };
  if (ctx.config.unmapped_use_default === false) return { key: null, skipped: "unmapped_user", ident };
  return { key: "", acct: null, ident };
}

// 用户名配对的账号在第一次见到真实事件时补上 userId（改名/大小写变化也不丢）
async function backfillAccount(ctx, state, sel) {
  const acct = sel.acct;
  if (!acct || !sel.ident) return;
  let dirty = false;
  if (sel.ident.uid && acct.user_id !== sel.ident.uid) {
    acct.user_id = sel.ident.uid;
    dirty = true;
  }
  if (sel.ident.uname && acct.username !== sel.ident.uname) {
    acct.username = sel.ident.uname;
    dirty = true;
  }
  if (dirty) await saveState(ctx, state);
}

// 打开「首次播放自动取码」时，把没绑定的 FBZ 用户排进队列，由定时任务统一发设备码
async function maybeQueueAutoPair(ctx, state, sel) {
  if (!sel || sel.key || !sel.ident) return;
  if (ctx.config.auto_pair_new_users !== true) return;
  const accounts = ensureAccounts(state);
  const matched = findAccountKey(state, sel.ident);
  if (matched && accounts[matched]?.access_token && accounts[matched]?.needs_reauth !== true) return;
  const idKey = sel.ident.uid ? `id:${sel.ident.uid.toLowerCase()}` : sel.ident.uname ? `name:${sel.ident.uname.toLowerCase()}` : "";
  if (!idKey) return;
  if (accounts[idKey]?.access_token && accounts[idKey]?.needs_reauth !== true) return;
  if (!state.auto_pair_queue || typeof state.auto_pair_queue !== "object") state.auto_pair_queue = {};
  if (state.auto_pair_queue[idKey]) return;
  state.auto_pair_queue[idKey] = { at: Date.now(), username: sel.ident.uname || null, user_id: sel.ident.uid || null };
  const acct = ensureAccount(state, idKey);
  if (sel.ident.uname && !acct.username) acct.username = sel.ident.uname;
  if (sel.ident.uid && !acct.user_id) acct.user_id = sel.ident.uid;
  await saveState(ctx, state);
  logStatus("auto_pair.queued", { account: idKey, user: sel.ident.uname || sel.ident.uid });
}

// ---------- 核心动作 ----------
async function doScrobble(ctx, action) {
  if (ctx.config.scrobble_enabled === false) return { skipped: "scrobble_disabled" };

  let media = normalizePlayback(ctx.request);
  if (!ctx.dryRun) media = await enrichFromHost(ctx, media);

  // Trakt/Ducklog 只有 start|pause|stop；周期进度用 pause 上报，避免打到不存在的 /scrobble/progress
  const endpoint = action === "progress" ? "/scrobble/pause" : `/scrobble/${action}`;
  const progressKnown =
    (Number.isFinite(media.percentage) && media.percentage > 0) ||
    Boolean(media.positionTicks && media.runtimeTicks);
  let progress = computeProgress(media);

  // 这条事件算哪个账号：带 FBZ 用户身份且该用户单独配对过 → 用他自己的 Ducklog 账号
  let state = null;
  let sel = { key: "", acct: null, ident: { uid: "", uname: "" } };
  if (!ctx.dryRun) {
    state = await loadState(ctx);
    sel = resolveSyncAccount(ctx, state);
    if (sel.skipped) {
      await maybeQueueAutoPair(ctx, state, { key: "", ident: sel.ident });
      logStatus("account.skip", { reason: sel.skipped, user: sel.ident.uname || sel.ident.uid || null });
      return { skipped: sel.skipped, user: sel.ident.uname || sel.ident.uid || null };
    }
    if (sel.acct) await backfillAccount(ctx, state, sel);
    else await maybeQueueAutoPair(ctx, state, sel);
  }
  const key = sel.key ? `${sel.key}|${progressKeyOf(media)}` : progressKeyOf(media);

  if (!hasIds(media)) {
    return { skipped: "missing_tmdb_id", mediaType: media.mediaType, title: media.title || null };
  }
  // 时长与百分比都拿不到时不写进度，避免把 0% 当成真实播放位置覆盖掉 Ducklog 里的记录
  if (!progressKnown && (action === "pause" || action === "progress")) {
    return { skipped: "missing_runtime", action, mediaType: media.mediaType };
  }
  // stop 偶尔不带位置：退回本进程最后上报过的进度，绝不拿 0.1 覆盖已有续播记录
  if (!progressKnown && action === "stop") {
    const remembered = lastKnownProgress.get(key);
    if (!remembered) return { skipped: "missing_progress", action, mediaType: media.mediaType };
    progress = remembered;
  }
  if (progress <= 0 && (action === "start" || action === "stop")) progress = 0.1;
  if (shouldThrottle(ctx, media, action, key)) return { skipped: "throttled", action };

  if (action === "stop") {
    const prev = recentStops.get(key);
    if (prev && Date.now() - prev.at < STOP_DEDUPE_MS) {
      // playback.stopped 与 playback.scrobble 都会走到这里：一次结束只发一次 /scrobble/stop
      logStatus("scrobble.dedupe", { action, progress, reason: "duplicate_stop" });
      return { skipped: "duplicate_stop", action, progress };
    }
  }

  const body = buildScrobbleBody(media, progress);
  if (ctx.dryRun) return { dryRun: true, action, endpoint, progress, body };

  const stopRec = action === "stop" ? beginStop(key, progress) : null;
  if (sel.key ? !sel.acct?.access_token : !state.access_token) {
    if (stopRec) stopRec.done = true;
    if (sel.key) {
      await notifyOnce(
        ctx,
        state,
        `account_not_bound:${sel.key}`,
        NOTIFY_DEDUPE_MS,
        `Ducklog 未绑定（${accountLabel(state, sel.key)}）`,
        `FBZ 用户 ${accountLabel(state, sel.key)} 还没有绑定 Ducklog 账号（或令牌失效），请管理员在插件配置里为其取配对码。`,
        "warning",
      );
      return { skipped: "account_not_bound", account: sel.key, user: sel.ident.uname || null };
    }
    return { skipped: "no_token", hint: "等待 Ducklog 设备码授权完成" };
  }

  const res = sel.key
    ? await accountApiCall(ctx, state, sel.key, sel.acct, endpoint, { method: "POST", body })
    : await apiCall(ctx, state, endpoint, { method: "POST", body });
  // 响应 action=scrobble 表示服务端已按阈值记了观看；409 = 1 小时内已经记过
  const respAction = res.json && typeof res.json === "object" ? res.json.action : null;
  const watched =
    action === "stop" &&
    (res.status === 409 ||
      (res.ok &&
        (typeof respAction === "string" ? respAction === "scrobble" : progress >= FALLBACK_WATCHED_THRESHOLD)));
  if (stopRec) {
    stopRec.done = true;
    stopRec.watched = true === watched;
  }
  logStatus("scrobble", {
    action,
    endpoint,
    progress,
    tmdb: media.showTmdbId || media.tmdbId,
    status: res.status,
    ok: res.ok,
    watched,
  });
  if (res.ok) {
    rememberProgress(media, progress, key);
    if (watched) await rememberHistory(ctx, key, Date.now());
    return { ok: true, action, progress, tmdb: media.showTmdbId || media.tmdbId };
  }
  if (res.status === 409) {
    // 1 小时内重复 stop：观看已经记过；写进去重缓存，后续 user.item.played 不再补写历史
    rememberProgress(media, progress, key);
    if (action === "stop") await rememberHistory(ctx, key, Date.now());
    return { ok: true, action, duplicate: true };
  }
  logWarn(`scrobble/${action} 失败`, res.status, shortText(res.text));
  return { ok: false, action, status: res.status, error: shortText(res.text) };
}

async function doHistory(ctx) {
  if (ctx.config.history_on_played === false) return { skipped: "history_disabled" };
  // FBZ 的 user.item.played 带 played 字段：取消已看（played=false）不能往 Ducklog 写历史
  if (ctx.request && ctx.request.played === false) {
    return { skipped: "unplayed_ignored", itemId: firstOf(ctx.request.itemId, ctx.request.item?.id) || null };
  }

  let media = normalizePlayback(ctx.request);
  if (!ctx.dryRun) media = await enrichFromHost(ctx, media);

  if (!hasIds(media)) {
    return { skipped: "missing_tmdb_id", mediaType: media.mediaType, title: media.title || null };
  }

  const body = buildHistoryBody(media);
  if (ctx.dryRun) return { dryRun: true, endpoint: "/sync/history", body };

  const state = await loadState(ctx);
  const sel = resolveSyncAccount(ctx, state);
  if (sel.skipped) {
    await maybeQueueAutoPair(ctx, state, { key: "", ident: sel.ident });
    logStatus("account.skip", { reason: sel.skipped, user: sel.ident.uname || sel.ident.uid || null });
    return { skipped: sel.skipped, user: sel.ident.uname || sel.ident.uid || null };
  }
  if (sel.acct) await backfillAccount(ctx, state, sel);
  else await maybeQueueAutoPair(ctx, state, sel);
  if (sel.key ? !sel.acct?.access_token : !state.access_token) {
    if (sel.key) {
      await notifyOnce(
        ctx,
        state,
        `account_not_bound:${sel.key}`,
        NOTIFY_DEDUPE_MS,
        `Ducklog 未绑定（${accountLabel(state, sel.key)}）`,
        `FBZ 用户 ${accountLabel(state, sel.key)} 还没有绑定 Ducklog 账号（或令牌失效），请管理员在插件配置里为其取配对码。`,
        "warning",
      );
      return { skipped: "account_not_bound", account: sel.key, user: sel.ident.uname || null };
    }
    return { skipped: "no_token" };
  }

  const histKey = sel.key ? `${sel.key}|${progressKeyOf(media)}` : progressKeyOf(media);
  const skipDuplicate = (via) => {
    logStatus("history.dedupe", {
      via,
      tmdb: media.showTmdbId || media.tmdbId,
      season: media.season || null,
      episode: media.episode || null,
    });
    return { skipped: "duplicate_history", tmdb: media.showTmdbId || media.tmdbId };
  };
  // 窗口内重复标记直接跳过，别在 Ducklog 里堆重复历史
  if (await shouldSkipHistory(ctx, media, histKey)) return skipDuplicate("window");

  // 结束播放时 playback.stopped（→ /scrobble/stop 达到阈值已让 Ducklog 记了观看）与
  // user.item.played（→ 这里）几乎同时到达：先等同一集的 stop 落定，避免再写一条 /sync/history
  if (await waitWatchedByStop(histKey)) return skipDuplicate("scrobble_stop");
  // 等待期间并发的另一次标记可能已写入去重缓存，再查一次
  if (await shouldSkipHistory(ctx, media, histKey)) return skipDuplicate("window");

  const res = sel.key
    ? await accountApiCall(ctx, state, sel.key, sel.acct, "/sync/history", { method: "POST", body })
    : await apiCall(ctx, state, "/sync/history", { method: "POST", body });
  logStatus("history", { status: res.status, ok: res.ok, added: res.json?.added ?? null });
  if (res.ok) {
    await rememberHistory(ctx, histKey, Date.now());
    return { ok: true, added: res.json?.added ?? null };
  }
  logWarn("写入观看历史失败", res.status, shortText(res.text));
  return { ok: false, status: res.status, error: shortText(res.text) };
}

// ---------- 设备码授权 ----------
async function startDeviceFlow(ctx, state) {
  if (!ctx.config.client_id) return { skipped: "missing_client_id" };
  const res = await duckFetch(`${authBase(ctx.config)}/oauth/device/code`, {
    method: "POST",
    clientId: ctx.config.client_id,
    body: tokenPayload(ctx),
    ctx,
  });
  if (!res.ok || !res.json?.device_code) {
    logWarn("申请设备码失败", res.status, shortText(res.text));
    return { ok: false, status: res.status, error: shortText(res.text) };
  }
  const j = res.json;
  state.device = {
    device_code: j.device_code,
    user_code: j.user_code,
    verification_url: j.verification_url || `${authBase(ctx.config)}/activate`,
    interval: Number(j.interval) || 5,
    expires_at: new Date(Date.now() + (Number(j.expires_in) || 600) * 1000).toISOString(),
    requested_at: new Date().toISOString(),
  };
  await saveState(ctx, state);
  // 配对码直接写回配置页，用户不用再翻日志或通知
  await syncPairingFields(ctx, state);
  return await announceDevice(ctx, state);
}

// 把当前生效的配对码打到 stdout 并推送一次通知（同一个码只推一次，避免刷屏）
async function announceDevice(ctx, state) {
  const d = state.device;
  if (!d?.user_code) return { skipped: "no_device_code" };
  console.log(
    `[ducklog-sync] 设备码授权：打开 ${d.verification_url} 输入 ${d.user_code} ` +
      `（${Math.max(1, Math.round((Date.parse(d.expires_at) - Date.now()) / 60000))} 分钟内有效）`,
  );
  // 标题里直接带配对码：部分通知目标（例如自定义 Telegram 模板）不含 {{message}} 占位符，
  // 正文会被模板丢弃，只有标题一定能显示出来。
  await notifyOnce(
    ctx,
    state,
    `device_code:${d.user_code}`,
    NOTIFY_DEDUPE_MS,
    `Ducklog 授权码 ${d.user_code}`,
    `打开 ${d.verification_url} 输入授权码 ${d.user_code}（约 10 分钟内有效）。`,
    "info",
  );
  return {
    ok: true,
    userCode: d.user_code,
    verificationUrl: d.verification_url,
    expiresAt: d.expires_at,
    hint: `打开 ${d.verification_url} 输入 ${d.user_code} 完成授权`,
  };
}

async function pollDeviceFlow(ctx, state) {
  const device = state.device;
  if (!device?.device_code) return { skipped: "no_device_code" };
  if (Date.parse(device.expires_at) < Date.now()) {
    state.device = undefined;
    await saveState(ctx, state);
    await syncPairingFields(ctx, state, "默认账号的配对码已过期：重新勾选「① 获取配对码」即可拿新码");
    return { ok: false, expired: true };
  }
  const res = await duckFetch(`${authBase(ctx.config)}/oauth/device/token`, {
    method: "POST",
    clientId: ctx.config.client_id,
    body: tokenPayload(ctx, { code: device.device_code }),
    ctx,
  });
  if (res.status === 200 && res.json?.access_token) {
    applyToken(state, res.json);
    state.device = undefined;
    state.token_error = undefined;
    state.token_invalid_at = undefined;
    await saveState(ctx, state);
    await syncPairingFields(ctx, state, `默认账号已授权，令牌到期 ${state.expires_at || "未知"}`);
    logStatus("device.authorized", {
      expires_at: state.expires_at || null,
      has_refresh: Boolean(state.refresh_token),
      scope: state.scope || null,
    });
    await notifyOnce(
      ctx,
      state,
      "device_authorized",
      NOTIFY_DEDUPE_MS,
      "Ducklog 授权成功",
      "设备已完成绑定，播放进度与观看历史将自动同步。",
      "success",
    );
    return { ok: true, authorized: true };
  }
  if (res.status === 400) {
    logStatus("设备码待确认", { user_code: device.user_code, status: res.status });
    return {
      ok: true,
      pending: true,
      userCode: device.user_code,
      verificationUrl: device.verification_url,
      expiresAt: device.expires_at,
      hint: `打开 ${device.verification_url} 输入 ${device.user_code} 完成授权`,
    };
  }
  if (res.status === 429) return { ok: true, slowDown: true };
  if ([404, 409, 410, 418].includes(res.status)) {
    state.device = undefined;
    await saveState(ctx, state);
    const reason =
      res.status === 418 ? "用户在授权页拒绝了请求" : res.status === 410 ? "授权码已过期" : "设备码已失效";
    await syncPairingFields(ctx, state, `${reason}：重新勾选「① 获取配对码」可再申请`);
    await notifyOnce(
      ctx,
      state,
      `device_failed:${reason}`,
      NOTIFY_DEDUPE_MS,
      "Ducklog 授权未完成",
      `${reason}，稍后将自动重新申请。`,
      "warning",
    );
    return { ok: false, status: res.status, reason };
  }
  logWarn("轮询设备码异常", res.status, shortText(res.text));
  return { ok: false, status: res.status };
}

let tickInFlight = false;

async function doTick(ctx) {
  // 宿主超时重试会和下一分钟的定时 tick 叠在一起：同一时刻只跑一轮，避免 KV/DB 与内存被并发拖爆
  if (tickInFlight) {
    logStatus("tick.skip", { reason: "busy", hint: "上一轮定时任务尚未结束" });
    return { skipped: "busy" };
  }
  tickInFlight = true;
  try {
    return await doTickWork(ctx);
  } finally {
    tickInFlight = false;
  }
}

async function doTickWork(ctx) {
  const state = await loadState(ctx);
  const summary = { token: state.access_token ? "present" : "absent" };
  logStatus("tick", {
    host: ctx.hostBase || "(未配置)",
    host_token: Boolean(ctx.hostToken),
    client_id: Boolean(ctx.config.client_id),
    token: summary.token,
    expires_at: state.expires_at || null,
    has_refresh: Boolean(state.refresh_token),
    device_pending: Boolean(state.device?.device_code),
  });

  // 兜底清理：超时/失效的待配对设备码、长期未绑定且无待激活码的账号占位、过期的自动发码排队
  {
    let swept = false;
    const nowMs = Date.now();
    if (state.account_devices && typeof state.account_devices === "object") {
      for (const [key, d] of Object.entries(state.account_devices)) {
        // 过期/失效的由 pollAccountDevice 处理（会同步写回配置页）；这里只清掉残缺条目
        if (!d?.device_code) {
          dropPendingAccount(state, key);
          swept = true;
        }
      }
    }
    if (state.accounts && typeof state.accounts === "object") {
      for (const [key, a] of Object.entries(state.accounts)) {
        if (a && !a.access_token) {
          const created = Date.parse(a.created_at || 0) || 0;
          const pending = Boolean(state.account_devices?.[key]);
          const queued = Boolean(state.auto_pair_queue?.[key]);
          if (!pending && !queued && created && nowMs - created > 60 * 60 * 1000) {
            delete state.accounts[key];
            swept = true;
          }
        }
      }
    }
    if (state.auto_pair_queue && typeof state.auto_pair_queue === "object") {
      for (const [key, q] of Object.entries(state.auto_pair_queue)) {
        if (!q || nowMs - Number(q.at || 0) > 24 * 3600 * 1000) {
          delete state.auto_pair_queue[key];
          swept = true;
        }
      }
    }
    if (swept) await saveState(ctx, state);
  }

  // 后台试跑没有宿主令牌，设备码只存在进程内存；这里用真实派发的令牌落一次 KV
  if (ctx.hostToken && state.device?.device_code && state.device.persisted !== true) {
    state.device.persisted = true;
    await saveState(ctx, state);
    logStatus("device.persisted", {
      user_code: state.device.user_code,
      expires_at: state.device.expires_at || null,
    });
  }

  // 配置页勾选「获取配对码」后，当轮立刻申请；已授权也允许（换账号 / 提前取码）。
  // 写回失败（管理员令牌 401 等）时配置会永远停在 true，旧逻辑于是每一分钟的定时任务
  // 都重新申请设备码并推一条通知（诊断包里 49 个 tick → 49 条通知的根因）。
  // 改为本地 ack：一次勾选只处理一次，配置被重置为 false 后才允许下次取码。
  const pairingWanted = ctx.config.pairing_action === true;
  const targetKeys = parsePairingTargets(ctx.config.pairing_user);
  const ackValue = targetKeys.join(",");
  // 1.2.11 的布尔 ack 升级成「已处理的目标」字符串（"" = 默认账号）
  if (state.pairing_handled_target === undefined && state.pairing_action_ack === true) {
    state.pairing_handled_target = "";
  }
  if (!pairingWanted) {
    if (state.pairing_handled_target !== undefined || state.pairing_action_ack === true) {
      state.pairing_action_ack = false;
      state.pairing_handled_target = undefined;
      state.pairing_stuck_logged = false;
      await saveState(ctx, state);
      logStatus("pairing.ack.reset", { reason: "config_cleared" });
    }
  } else if (state.pairing_handled_target === ackValue) {
    if (state.pairing_stuck_logged !== true) {
      state.pairing_stuck_logged = true;
      await saveState(ctx, state);
      logStatus("pairing.action.ignored", {
        reason: "already_handled_config_stuck_true",
        target: ackValue || "(default)",
      });
    }
  } else if (targetKeys.length) {
    // 指定了用户（可多个）：给名单里每个人各自申请设备码，绑定各自的 Ducklog 账号
    if (!summary.account_devices) summary.account_devices = {};
    for (const key of targetKeys) {
      const acct = ensureAccount(state, key);
      const exp = acct.expires_at ? Date.parse(acct.expires_at) : 0;
      if (acct.access_token && acct.needs_reauth !== true && exp && exp > Date.now() + 60 * 1000) {
        // 已经绑定好且令牌有效：不重复发码
        summary.account_devices[key] = { skipped: "already_bound", account: key, user: accountLabel(state, key) };
        continue;
      }
      const d = state.account_devices && state.account_devices[key];
      const pendingValid = d?.device_code && Date.parse(d.expires_at || 0) > Date.now();
      summary.account_devices[key] = pendingValid
        ? await announceAccountDevice(ctx, state, key)
        : await startAccountDevice(ctx, state, key);
    }
    state.pairing_handled_target = ackValue;
    state.pairing_action_ack = false;
    await saveState(ctx, state);
    return summary;
  } else {
    const hadToken = Boolean(state.access_token);
    const pendingValid = state.device?.device_code && Date.parse(state.device.expires_at || 0) > Date.now();
    // 已有仍有效的配对码就复用它，不重复申请新码
    summary.device = pendingValid ? await announceDevice(ctx, state) : await startDeviceFlow(ctx, state);
    state.pairing_handled_target = "";
    state.pairing_action_ack = true;
    await saveState(ctx, state);
    if (hadToken) {
      summary.token = "present";
      summary.expires_at = state.expires_at || null;
      summary.note = "已有令牌继续生效，完成新配对后切换";
    }
    return summary;
  }

  // 已挂起的配对码：每轮轮询一次。有令牌时也必须轮，否则换号那条路永远生效不了
  if (state.device?.device_code) {
    const polled = await pollDeviceFlow(ctx, state);
    summary.device = polled;
    if (polled?.authorized) {
      summary.token = "present";
      summary.expires_at = state.expires_at || null;
    } else if (
      (polled?.expired || polled?.ok === false) &&
      !state.access_token &&
      ctx.config.auto_device_login !== false
    ) {
      // 只有「还没授权」时才自动补发新码；已授权时挂起码过期就让它清掉，不刷通知
      const expired = polled?.expired === true;
      const backoffUntil = state.device_renew_after ? Date.parse(state.device_renew_after) : 0;
      const inBackoff = backoffUntil && Date.now() < backoffUntil;
      if (!expired) {
        // 异常状态码（不在 400/404/409/410/418 内）：不立刻换码，设 5 分钟退避，期内只轮询同一个码
        if (!inBackoff) {
          state.device_renew_after = new Date(Date.now() + DEVICE_RENEW_BACKOFF_MS).toISOString();
          await saveState(ctx, state);
        }
        summary.device = { ...polled, renew_deferred_until: state.device_renew_after };
      } else {
        state.device_renew_after = new Date(Date.now() + DEVICE_RENEW_BACKOFF_MS).toISOString();
        await saveState(ctx, state);
        logStatus("device.renew", { previous: "expired" });
        summary.device = await startDeviceFlow(ctx, state);
      }
    }
  }

  // 多用户：各自挂起的设备码（不自动续码；过期/失效后由管理员重新勾选「获取配对码」）
  if (state.account_devices && typeof state.account_devices === "object") {
    for (const key of Object.keys(state.account_devices)) {
      if (deadlineLeft(ctx) < 900) {
        summary.deferred = "account_devices";
        break;
      }
      const polled = await pollAccountDevice(ctx, state, key);
      if (!summary.account_devices) summary.account_devices = {};
      summary.account_devices[key] = polled;
    }
  }

  // 自动取码模式：首次播放出现过的未配对用户，由这里补设备码（每人最多 30 分钟一次）
  if (ctx.config.auto_pair_new_users === true && state.auto_pair_queue && typeof state.auto_pair_queue === "object") {
    for (const [key, q] of Object.entries(state.auto_pair_queue)) {
      if (deadlineLeft(ctx) < 900) {
        summary.deferred = "auto_pair";
        break;
      }
      const boundKey = findAccountKey(state, { uid: q?.user_id || "", uname: q?.username || "" }) || (state.accounts?.[key] ? key : null);
      const bAcct = boundKey ? state.accounts[boundKey] : null;
      if (bAcct?.access_token && bAcct.needs_reauth !== true) {
        delete state.auto_pair_queue[key];
        await saveState(ctx, state);
        logStatus("auto_pair.bound", { account: boundKey, user: accountLabel(state, boundKey) });
        continue;
      }
      if (Date.now() - Number(q?.at || 0) > 24 * 3600 * 1000) {
        delete state.auto_pair_queue[key];
        await saveState(ctx, state);
        logStatus("auto_pair.expired", { account: key });
        continue;
      }
      const d = state.account_devices && state.account_devices[key];
      if (d?.device_code && Date.parse(d.expires_at || 0) > Date.now()) continue;
      const acct = state.accounts?.[key];
      const lastAt = acct?.auto_pair_requested_at ? Date.parse(acct.auto_pair_requested_at) : 0;
      if (lastAt && Date.now() - lastAt < AUTO_PAIR_RETRY_MS) continue;
      const a = ensureAccount(state, key);
      if (q?.username && !a.username) a.username = q.username;
      if (q?.user_id && !a.user_id) a.user_id = q.user_id;
      a.auto_pair_requested_at = new Date().toISOString();
      if (!summary.account_devices) summary.account_devices = {};
      summary.account_devices[key] = await startAccountDevice(ctx, state, key);
    }
  }

  if (deadlineLeft(ctx) < 600) {
    summary.deferred = summary.deferred || "budget";
    return summary;
  }

  if (state.access_token) {
    const token = await ensureToken(ctx, state);
    summary.token = token ? "present" : "refresh_failed";
    summary.expires_at = state.expires_at || null;
    if (!token) {
      if (ctx.config.auto_device_login !== false) summary.device = await startDeviceFlow(ctx, state);
      return summary;
    }

    const lastCheck = state.token_checked_at ? Date.parse(state.token_checked_at) : 0;
    if (lastCheck && Date.now() - lastCheck < TOKEN_VERIFY_INTERVAL_MS) {
      // 刚校验过且令牌未变：直接复用结果，不发请求
      summary.user = state.token_user || null;
      summary.token_check = { ok: true, cached: true };
      return summary;
    }

    if (deadlineLeft(ctx) < 1200) {
      summary.deferred = "token_check";
      return summary;
    }
    const check = await verifyToken(ctx, state);
    summary.token_check = check;
    logStatus("token.verified", {
      ok: check.ok === true,
      status: check.status || 0,
      user: check.user || null,
      cleared: check.cleared === true,
      error: check.ok ? null : check.error || check.reason || null,
    });
    if (check.ok) {
      summary.user = check.user || null;
      return summary;
    }
    if (check.cleared && ctx.config.auto_device_login !== false) {
      summary.token = "invalid_cleared";
      summary.device = state.device?.device_code ? await pollDeviceFlow(ctx, state) : await startDeviceFlow(ctx, state);
    }
    return summary;
  }

  if (ctx.config.auto_device_login === false) {
    summary.hint = "未开启自动设备码授权，请手动填写访问令牌";
    return summary;
  }
  // 本轮已经处理过设备码（待确认 / 刚补发 / 刚授权）就不再重复申请
  if (summary.device) return summary;
  if (deadlineLeft(ctx) < 900) {
    summary.deferred = summary.deferred || "device_start";
    return summary;
  }
  summary.device = await startDeviceFlow(ctx, state);
  return summary;
}

// 校验访问令牌是否真的被 Ducklog 接受：只有 expires_at 缺失时这是唯一可靠判据
async function verifyToken(ctx, state) {
  const clientId = String(ctx.config.client_id || "");
  if (!state.access_token) return { ok: false, reason: "no_token" };
  if (!clientId) return { ok: false, reason: "no_client_id" };

  const res = await duckFetch(`${apiBase(ctx.config)}/users/me?extended=full`, {
    clientId,
    token: state.access_token,
    ctx,
  });
  const user = res.json?.username || res.json?.user?.username || res.json?.ids?.slug || null;

  if (res.ok) {
    state.token_checked_at = new Date().toISOString();
    state.token_user = user || state.token_user || null;
    if (user) state.token_user = user;
    await saveState(ctx, state);
    return { ok: true, status: res.status, user: user || null };
  }

  if (res.status === 401 || res.status === 403) {
    // 配置填的令牌已失效：记录拒绝值，清空生效令牌，下一轮走设备码授权
    if (state.config_access_token) state.config_access_token_rejected = state.config_access_token;
    state.access_token = undefined;
    state.expires_at = undefined;
    state.token_invalid_at = new Date().toISOString();
    state.token_error = shortText(res.text);
    await saveState(ctx, state);
    await notifyOnce(
      ctx,
      state,
      "token_invalid",
      NOTIFY_DEDUPE_MS,
      "Ducklog 令牌失效",
      `访问令牌被拒绝（HTTP ${res.status}），已清空并将在下一轮发起设备码授权。`,
      "warning",
    );
    return { ok: false, status: res.status, cleared: true, error: shortText(res.text) };
  }

  return { ok: false, status: res.status, error: shortText(res.text) };
}

// 把当前运行状态整体打到日志：FBZ 后端日志里就能看到关键信息
async function doStatus(ctx) {
  // 没有宿主地址时不去读 KV，避免启动阶段刷噪音日志
  const state = await loadState(ctx);
  const snapshot = {
    version: VERSION,
    host_base: ctx.hostBase || null,
    host_token_present: Boolean(ctx.hostToken),
    client_id_present: Boolean(ctx.config.client_id),
    client_secret_present: Boolean(ctx.config.client_secret),
    api_domain: apiBase(ctx.config),
    auth_domain: authBase(ctx.config),
    auto_device_login: ctx.config.auto_device_login !== false,
    scrobble_enabled: ctx.config.scrobble_enabled !== false,
    history_on_played: ctx.config.history_on_played !== false,
    progress_throttle_minutes: Number(ctx.config.progress_throttle_minutes) || 0,
    history_dedupe_minutes: Number(ctx.config.history_dedupe_minutes) || 0,
    token: {
      present: Boolean(state.access_token),
      expires_at: state.expires_at || null,
      has_refresh: Boolean(state.refresh_token),
    },
    device: state.device
      ? { user_code: state.device.user_code, verification_url: state.device.verification_url, expires_at: state.device.expires_at }
      : null,
    accounts: accountsBrief(state),
    account_devices: state.account_devices && typeof state.account_devices === "object"
      ? Object.fromEntries(
          Object.entries(state.account_devices).map(([k, d]) => [k, { user_code: d.user_code, expires_at: d.expires_at }]),
        )
      : {},
    problems: !ctx.hostToken
      ? ["启动阶段（尚无宿主执行令牌），配置与令牌状态将在首次事件派发时读取"]
      : [
          !ctx.config.client_id && "缺少 client_id（Ducklog → Settings → Developer Apps）",
          !ctx.hostBase && "缺少 FBZ 地址（配置 fbz_base_url 或环境变量 FBZ_BASE_URL）",
          !state.access_token && !state.device && "尚无令牌（等待设备码授权）",
          ...accountsBrief(state)
            .filter((a) => a.needs_reauth || !a.bound)
            .map((a) => `用户 ${a.username || a.user_id || a.key} 未绑定或需重新配对`),
        ].filter(Boolean),
  };
  logStatus("status", snapshot);
  if (snapshot.device) {
    console.log(`[ducklog-sync] 待授权：打开 ${snapshot.device.verification_url} 输入 ${snapshot.device.user_code}`);
  }
  return snapshot;
}

// ---------- 处理器表 ----------
const handlers = {
  "playback.start": (ctx) => doScrobble(ctx, "start"),
  "playback.pause": (ctx) => doScrobble(ctx, "pause"),
  // 从暂停恢复：Ducklog 的 scrobble/start 才是「Now Watching」，不补这一枪的话
  // 暂停后「正在观看」的进度条会消失（明明还在播）
  "playback.unpause": (ctx) => doScrobble(ctx, "start"),
  "playback.progress": (ctx) => doScrobble(ctx, "progress"),
  "playback.stop": (ctx) => doScrobble(ctx, "stop"),
  "playback.scrobble": (ctx) => {
    const action = String(firstOf(ctx.request?.action, ctx.request?.scrobbleAction) || "stop").toLowerCase();
    return doScrobble(ctx, ["start", "pause", "stop", "progress"].includes(action) ? action : "stop");
  },
  "history.played": (ctx) => doHistory(ctx),
  "sync.tick": (ctx) => doTick(ctx),
  "sync.status": (ctx) => doStatus(ctx),
};

// ---------- HTTP 服务 ----------
function buildContext(envelope, headers) {
  const config = { ...DEFAULTS, ...(envelope.config || {}) };
  return {
    pluginId: envelope.pluginId || PLUGIN_ID,
    hookEvent: envelope.hookEvent || "",
    handler: envelope.handler || "",
    config,
    request: envelope.request ?? envelope.source?.payload ?? {},
    dryRun: envelope.dryRun === true,
    readOnly: envelope.readOnly === true,
    hostBase: resolveHostBase(config, headers),
    hostToken: headers["x-fbz-plugin-token"] || "",
    // 单次 hook 处理的时间预算：超过就尽快返回，绝不让宿主等到 PLUGIN_TIMEOUT_MS 判超时重试
    deadline: Date.now() + HOOK_BUDGET_MS,
  };
}

function secretOk(headers, secret) {
  if (!secret) return true;
  const provided = String(headers["x-fbz-plugin-secret"] || "");
  const digest = crypto.createHash("sha256").update(provided).digest();
  const expected = crypto.createHash("sha256").update(secret).digest();
  return crypto.timingSafeEqual(digest, expected);
}

function sendJson(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": body.length });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("请求体超过 2 MiB"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

const server = http.createServer(async (req, res) => {
  const pathname = (req.url || "/").split("?")[0];
  const secret = process.env.FBZ_PLUGIN_SECRET || "";

  if (req.method === "GET" && (pathname === "/health" || pathname === "/healthz")) {
    return sendJson(res, 200, { ok: true, pluginId: PLUGIN_ID, version: VERSION });
  }
  if (req.method === "GET" && pathname === "/") {
    return sendJson(res, 200, {
      ok: true,
      pluginId: PLUGIN_ID,
      version: VERSION,
      handlers: Object.keys(handlers),
    });
  }
  if (req.method !== "POST") return sendJson(res, 405, { ok: false, error: "method_not_allowed" });
  if (!secretOk(req.headers, secret)) return sendJson(res, 401, { ok: false, error: "invalid_plugin_secret" });

  let raw;
  try {
    raw = await readBody(req);
  } catch (err) {
    return sendJson(res, err.status || 400, { ok: false, error: err.message });
  }

  let envelope;
  try {
    envelope = JSON.parse(raw || "{}");
  } catch {
    return sendJson(res, 400, { ok: false, error: "invalid_json" });
  }

  const handler = handlers[envelope.handler];
  if (!handler) {
    logWarn("未知 handler", envelope.handler);
    return sendJson(res, 404, { ok: false, error: `unknown_handler:${envelope.handler}` });
  }

  const ctx = buildContext(envelope, req.headers);
  if (ctx.hostToken && (!envelope.config || Object.keys(envelope.config).length === 0)) {
    const hostCfg = await fetchHostConfig(ctx);
    if (hostCfg) {
      ctx.config = { ...ctx.config, ...hostCfg };
      if (!ctx.hostBase && hostCfg.fbz_base_url) ctx.hostBase = trimSlash(hostCfg.fbz_base_url);
      logStatus("config.loaded", {
        keys: Object.keys(hostCfg),
        client_id_present: Boolean(ctx.config.client_id),
        access_token_present: Boolean(ctx.config.access_token),
      });
    }
  }
  logStatus("hook", {
    handler: envelope.handler,
    event: ctx.hookEvent || "-",
    dryRun: ctx.dryRun,
    readOnly: ctx.readOnly,
    itemId: firstOf(ctx.request?.itemId, ctx.request?.item?.id, ctx.request?.ItemId) || "-",
  });

  try {
    const result = await handler(ctx);
    logStatus("hook.result", { handler: envelope.handler, result });
    return sendJson(res, 200, { ok: true, result });
  } catch (err) {
    logWarn("处理失败", envelope.handler, err.stack || err.message);
    return sendJson(res, 500, { ok: false, error: err.message });
  }
});

const bind = process.env.FBZ_PLUGIN_BIND || "";
const bindHost = bind ? bind.split(":")[0] : process.env.HOST || "127.0.0.1";
const bindPort = bind ? Number(bind.split(":")[1]) : Number(process.env.PORT || 19190);

server.listen(bindPort, bindHost, async () => {
  logStatus("started", {
    version: VERSION,
    bind: `http://${bindHost}:${bindPort}`,
    secret_required: Boolean(process.env.FBZ_PLUGIN_SECRET),
    host_base_env: process.env.FBZ_BASE_URL || "",
    handlers: Object.keys(handlers),
  });
  // 启动后打一次状态快照：没有宿主令牌，只能报告配置层面的问题
  try {
    await doStatus({
      pluginId: PLUGIN_ID,
      hookEvent: "",
      handler: "startup",
      config: { ...DEFAULTS },
      request: {},
      dryRun: false,
      readOnly: false,
      hostBase: resolveHostBase({ ...DEFAULTS }, {}),
      hostToken: "",
    });
  } catch (err) {
    logWarn("启动状态快照失败", err.message);
  }
});
