// Ducklog 同步插件自检脚本：验证同步逻辑 + 日志状态输出（面板方案已回退）
// 用法：node selftest.mjs
//   可选真实上游校验：DUCKLOG_CLIENT_ID=xxx DUCKLOG_ACCESS_TOKEN=yyy node selftest.mjs
import { spawn } from "node:child_process";
import path from "node:path";

const PLUGIN_DIR = import.meta.dirname;
const SECRET = process.env.SELFTEST_SECRET || "selftest-secret";
const BIND = process.env.SELFTEST_BIND || "127.0.0.1:19190";
const BASE = `http://${BIND}`;
const API = "https://ducklog-api.feifeiduck.cn";

const child = spawn(process.execPath, ["server.mjs"], {
  cwd: PLUGIN_DIR,
  env: { ...process.env, FBZ_PLUGIN_SECRET: SECRET, FBZ_PLUGIN_BIND: BIND },
  stdio: ["ignore", "pipe", "pipe"],
});
let serverLog = "";
child.stdout.on("data", (d) => (serverLog += d));
child.stderr.on("data", (d) => (serverLog += d));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: Boolean(cond) });
  const extra = cond ? "" : `  -> ${JSON.stringify(detail)?.slice(0, 300)}`;
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra}`);
}

async function waitHealth() {
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`${BASE}/health`);
      if (res.ok) return await res.json();
    } catch {}
    await sleep(100);
  }
  throw new Error(`服务未就绪，日志：\n${serverLog}`);
}

async function post(body, { secret = SECRET } = {}) {
  const res = await fetch(`${BASE}/hook`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(secret ? { "X-FBZ-Plugin-Secret": secret } : {}) },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, json, text };
}

// 版本号统一从 manifest 读，避免每次升级都要改断言
const MANIFEST_VERSION = JSON.parse(
  await import("node:fs").then((fs) => fs.readFileSync(new URL("./manifest.json", import.meta.url), "utf8")),
).version;

const config = { client_id: "selftest-client", auto_device_login: false, progress_throttle_minutes: 0 };

async function localChecks() {
  const health = await waitHealth();
  check("GET /health 探活", health.ok === true && health.pluginId === "duck.sync.ducklog", health);

  const noSecret = await post({ handler: "playback.start" }, { secret: "" });
  check("缺 X-FBZ-Plugin-Secret 返回 401", noSecret.status === 401, noSecret);

  const movie = await post({
    invocation: "async",
    pluginId: "duck.sync.ducklog",
    hookEvent: "playback.started",
    handler: "playback.start",
    config,
    dryRun: true,
    request: {
      item: { id: "item-1", itemType: "Movie", title: "沙丘", providerIds: { Tmdb: "438631" } },
      positionTicks: 6000000000,
      runtimeTicks: 93000000000,
    },
  });
  const m = movie.json?.result;
  check("电影 start 组包", m?.dryRun && m?.endpoint === "/scrobble/start", movie.json);
  check("电影 body 用 tmdb", m?.body?.movie?.ids?.tmdb === 438631 && m?.body?.progress > 5, m?.body);

  const episode = await post({
    invocation: "async",
    hookEvent: "playback.paused",
    handler: "playback.pause",
    config,
    dryRun: true,
    request: {
      item: {
        id: "item-2",
        itemType: "Episode",
        title: "绝命毒师",
        providerIds: { Tmdb: "62086", TvShow: "1396" },
        seasonNumber: 1,
        episodeNumber: 2,
      },
      positionTicks: 1000000000,
      runtimeTicks: 2000000000,
    },
  });
  const e = episode.json?.result;
  check("剧集 pause 组包", e?.dryRun && e?.endpoint === "/scrobble/pause", episode.json);
  check(
    "剧集 body 用剧集 TMDB + 季集",
    e?.body?.show?.ids?.tmdb === 1396 && e?.body?.episode?.season === 1 && e?.body?.episode?.number === 2,
    e?.body,
  );
  check("进度百分比换算", e?.progress === 50, e?.progress);

  const noId = await post({
    invocation: "async",
    hookEvent: "playback.stopped",
    handler: "playback.stop",
    config,
    dryRun: true,
    request: { item: { id: "item-3", itemType: "Movie", title: "无 ID 影片" } },
  });
  check("缺 TMDB 时跳过不写脏数据", noId.json?.result?.skipped === "missing_tmdb_id", noId.json);

  const legacy = await post({
    invocation: "async",
    hookEvent: "playback.stopped",
    handler: "playback.stop",
    config,
    dryRun: true,
    request: { itemType: "Episode", seriesTmdbId: 1396, seasonNumber: 2, episodeNumber: 5, percentage: 92 },
  });
  check("扁平载荷兼容", legacy.json?.result?.body?.episode?.number === 5 && legacy.json?.result?.progress === 92, legacy.json);

  const history = await post({
    invocation: "async",
    hookEvent: "user.item.played",
    handler: "history.played",
    config,
    dryRun: true,
    request: { item: { id: "item-2", itemType: "Episode", providerIds: { TvShow: "1396" }, seasonNumber: 1, episodeNumber: 2 } },
  });
  const h = history.json?.result;
  check(
    "标记已看 → /sync/history",
    h?.endpoint === "/sync/history" && h?.body?.shows?.[0]?.seasons?.[0]?.episodes?.[0]?.number === 2,
    history.json,
  );

  const movieHistory = await post({
    invocation: "async",
    hookEvent: "user.item.played",
    handler: "history.played",
    config,
    dryRun: true,
    request: { item: { id: "item-1", itemType: "Movie", providerIds: { tmdb: 438631 } } },
  });
  check("电影历史组包", movieHistory.json?.result?.body?.movies?.[0]?.ids?.tmdb === 438631, movieHistory.json);

  const unpause = await post({
    invocation: "async",
    hookEvent: "playback.unpaused",
    handler: "playback.unpause",
    config,
    dryRun: true,
    request: {
      item: {
        id: "item-2",
        itemType: "Episode",
        providerIds: { Tmdb: "62086", TvShow: "1396" },
        seasonNumber: 1,
        episodeNumber: 2,
      },
      positionTicks: 1000000000,
      runtimeTicks: 2000000000,
    },
  });
  const up = unpause.json?.result;
  check("暂停恢复 → /scrobble/start", up?.endpoint === "/scrobble/start" && up?.progress === 50, unpause.json);

  const unplayed = await post({
    invocation: "async",
    hookEvent: "user.item.played",
    handler: "history.played",
    config,
    dryRun: true,
    request: { item: { id: "item-1", itemType: "Movie", providerIds: { tmdb: 438631 } }, played: false },
  });
  check("取消已看 played=false 不写历史", unplayed.json?.result?.skipped === "unplayed_ignored", unplayed.json);

  const tick = await post({ invocation: "async", hookEvent: "scheduler.tick", handler: "sync.tick", config, request: {} });
  check("无令牌时计划任务给提示", typeof tick.json?.result?.hint === "string", tick.json);

  const unknown = await post({ handler: "nope.nope", config, request: {} });
  check("未知 handler 返回 404", unknown.status === 404, unknown);

  // ---------- 回退校验：/panel 已移除 ----------
  const panelGone = await fetch(`${BASE}/panel`);
  check("GET /panel 已回退（不存在的路由）", panelGone.status === 404 || panelGone.status === 405, panelGone.status);

  // ---------- 状态快照处理器 ----------
  const status = await post({ invocation: "async", handler: "sync.status", hookEvent: "", config, request: {} });
  const st = status.json?.result;
  check("sync.status 返回快照", status.status === 200 && st?.version === MANIFEST_VERSION, status.json);
  check("sync.status 标注缺失项", Array.isArray(st?.problems) && st.problems.length > 0, st?.problems);
  check(
    "sync.status 不含明文令牌",
    !JSON.stringify(st || {}).includes("access_token_val") && st?.token?.present === false,
    st?.token,
  );

  // ---------- manifest 交互式配置契约 ----------
  const manifest = JSON.parse(await (await import("node:fs/promises")).readFile(path.join(PLUGIN_DIR, "manifest.json"), "utf8"));
  const groups = [...new Set((manifest.configSchema || []).map((f) => f.group || "常规"))];
  const allowedTypes = ["string", "number", "boolean", "url", "select", "multiselect", "secret", "password"];
  check("配置表单分组 >= 3", groups.length >= 3, groups);
  check(
    "配置字段类型全部合法",
    (manifest.configSchema || []).every((f) => allowedTypes.includes(f.type) && f.key && f.label),
    (manifest.configSchema || []).map((f) => `${f.key}:${f.type}`),
  );
  const allowedBlocks = ["alert", "metrics", "table", "qr", "action_button", "form"];
  check(
    "uiBlocks 只用白名单类型",
    (manifest.uiBlocks || []).length > 0 && (manifest.uiBlocks || []).every((b) => allowedBlocks.includes(b.type)),
    (manifest.uiBlocks || []).map((b) => b.type),
  );
  check("manifest 版本与运行时一致", manifest.version === health.version, [manifest.version, health.version]);
  const dedupeField = (manifest.configSchema || []).find((f) => f.key === "history_dedupe_minutes");
  check(
    "配置含「标记已看」去重窗口",
    dedupeField?.type === "number" && /去重/.test(dedupeField?.label || ""),
    dedupeField,
  );

  // ---------- 日志状态输出（用户要求：状态在 FBZ 后端日志里可见） ----------
  await sleep(400);
  const logs = serverLog;
  check("日志含启动摘要 started", logs.includes("[ducklog-sync] started"), logs.slice(0, 200));
  check("日志含状态快照 status", logs.includes("[ducklog-sync] status"), logs.slice(0, 200));
  check("日志含派发记录 hook", logs.includes("[ducklog-sync] hook "), logs.slice(0, 200));
  check("日志含处理结果 hook.result", logs.includes("[ducklog-sync] hook.result"), logs.slice(0, 200));
  check("日志含 tick 记录", logs.includes("[ducklog-sync] tick"), logs.slice(0, 200));
  check("日志记录了事件名", logs.includes("playback.started") || logs.includes("scheduler.tick"), logs.slice(0, 400));
}

// ---------- 宿主模拟：验证配对码循环与通知去重（1.2.11 修复通知刷屏） ----------
async function hostChecks() {
  const http = await import("node:http");
  const kv = {};
  const notes = [];
  let deviceCounter = 0;
  let tokenMode = "pending"; // pending | error | gone | authorized
  let shortExpiry = false;
  const mock = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const url = new URL(req.url, "http://127.0.0.1");
      const raw = Buffer.concat(chunks).toString("utf8");
      const send = (code, obj) => {
        const b = Buffer.from(JSON.stringify(obj));
        res.writeHead(code, { "Content-Type": "application/json", "Content-Length": b.length });
        res.end(b);
      };
      if (url.pathname === "/api/plugin/kv/duck.state") {
        if (req.method === "GET") {
          return kv["duck.state"] ? send(200, { value: kv["duck.state"] }) : send(404, { error: "not_found" });
        }
        if (req.method === "PUT") {
          const body = JSON.parse(raw || "{}");
          kv["duck.state"] = body.value;
          return send(200, { ok: true });
        }
      }
      if (url.pathname === "/api/plugin/notifications") {
        notes.push(JSON.parse(raw || "{}"));
        return send(202, { ok: true });
      }
      if (url.pathname === "/api/plugin/config") return send(200, { values: {} });
      if (url.pathname.startsWith("/api/admin/plugins/")) return send(401, { error: "AUTH_REQUIRED" });
      if (url.pathname === "/oauth/device/code") {
        deviceCounter += 1;
        return send(200, {
          device_code: `dc-${deviceCounter}`,
          user_code: `UC${deviceCounter}`,
          verification_url: "https://ducklog.example/activate",
          interval: 5,
          expires_in: shortExpiry ? 1 : 600,
        });
      }
      if (url.pathname === "/oauth/device/token") {
        if (tokenMode === "authorized") {
          return send(200, {
            access_token: "access-tok",
            token_type: "bearer",
            expires_in: 3600,
            refresh_token: "refresh-tok",
            scope: "public",
          });
        }
        if (tokenMode === "error") return send(500, { error: "boom" });
        if (tokenMode === "gone") return send(410, { error: "expired" });
        return send(400, { error: "authorization_pending" });
      }
      if (url.pathname === "/users/me") return send(200, { username: "selftest" });
      send(404, { error: "not_found" });
    });
  });
  await new Promise((r) => mock.listen(0, "127.0.0.1", r));
  const mockBase = `http://127.0.0.1:${mock.address().port}`;
  const cfg = {
    client_id: "selftest-client",
    auto_device_login: true,
    pairing_action: true,
    fbz_base_url: mockBase,
    auth_domain: mockBase,
    api_domain: mockBase,
    fbz_admin_token: "bad-admin-token",
    progress_throttle_minutes: 0,
  };
  const hostTick = async () => {
    const res = await fetch(`${BASE}/hook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-FBZ-Plugin-Secret": SECRET,
        "X-FBZ-Plugin-Token": "host-token",
      },
      body: JSON.stringify({
        invocation: "async",
        pluginId: "duck.sync.ducklog",
        hookEvent: "scheduler.tick",
        handler: "sync.tick",
        config: cfg,
        request: {},
      }),
    });
    return await res.json();
  };

  await hostTick();
  check("配对码首次只推一条通知", notes.length === 1 && /UC1/.test(notes[0]?.title || ""), notes);
  check("写回 401 时本地也会记下 pairing ack", kv["duck.state"]?.pairing_action_ack === true, kv["duck.state"]?.pairing_action_ack);
  await hostTick();
  await hostTick();
  check("pairing_action 卡在 true 时不重复换码", kv["duck.state"]?.device?.device_code === "dc-1", kv["duck.state"]?.device?.device_code);
  check("pairing_action 卡住时通知不刷屏（3 个 tick 仍 1 条）", notes.length === 1, notes.length);

  tokenMode = "error";
  await hostTick();
  await hostTick();
  check("轮询异常进入退避且不换码", Boolean(kv["duck.state"]?.device_renew_after) && kv["duck.state"]?.device?.device_code === "dc-1", kv["duck.state"]?.device_renew_after);
  check("异常轮询不重复通知", notes.length === 1, notes.length);

  cfg.pairing_action = false;
  tokenMode = "pending";
  await hostTick();
  check("配置恢复 false 后清除本地 ack", kv["duck.state"]?.pairing_action_ack === false, kv["duck.state"]?.pairing_action_ack);
  cfg.pairing_action = true;
  await hostTick();
  check("再次勾选复用仍有效的配对码（不换码）", kv["duck.state"]?.device?.device_code === "dc-1", kv["duck.state"]?.device?.device_code);
  check("同一配对码不重复推送通知", notes.length === 1, notes.length);

  // 410（服务端判定授权码失效）→ 清掉并推一条「授权未完成」，不进入每分钟换码循环
  tokenMode = "gone";
  await hostTick();
  check("服务端 410 清掉当前配对码", !kv["duck.state"]?.device, kv["duck.state"]?.device);
  check("410 只推一条未完成通知", notes.length === 2 && /授权未完成/.test(notes[1]?.title || ""), notes.map((n) => n.title));

  // 下一个 tick 自动补发新码（用 1 秒有效期验收到期换码路径）
  tokenMode = "pending";
  shortExpiry = true;
  await hostTick();
  check("失效后自动补发新码", kv["duck.state"]?.device?.device_code === "dc-2", kv["duck.state"]?.device?.device_code);
  check("新配对码只推一条通知", notes.length === 3, notes.length);
  await sleep(1200);
  shortExpiry = false;
  await hostTick();
  check("配对码到期后自动换新码", kv["duck.state"]?.device?.device_code === "dc-3", kv["duck.state"]?.device?.device_code);
  check("到期换码只推一条通知", notes.length === 4, notes.length);

  tokenMode = "authorized";
  await hostTick();
  await hostTick();
  check("授权成功写入令牌", kv["duck.state"]?.access_token === "access-tok" && !kv["duck.state"]?.device, kv["duck.state"]?.access_token);
  check(
    "授权成功通知只出现一次",
    notes.filter((n) => /授权成功/.test(n.title || "")).length === 1,
    notes.map((n) => n.title),
  );

  mock.closeAllConnections?.();
  mock.close();
}

// ---------- 多用户：按 FBZ 用户各自取码绑定自己的 Ducklog 账号 ----------
async function multiUserChecks() {
  const http = await import("node:http");
  const kv = {};
  const notes = [];
  const calls = [];
  const issued = [];
  const adminValues = {
    client_id: "selftest-client",
    pairing_code: "",
    pairing_url: "",
    pairing_state: "",
    pairing_action: true,
    user_accounts: "",
  };
  let authorized = false;
  let deviceExpiresIn = 600;
  const mock = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const url = new URL(req.url, "http://127.0.0.1");
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? JSON.parse(raw) : {};
      const send = (code, obj) => {
        const b = Buffer.from(JSON.stringify(obj));
        res.writeHead(code, { "Content-Type": "application/json", "Content-Length": b.length });
        res.end(b);
      };
      const auth = String(req.headers.authorization || "");
      if (url.pathname === "/api/plugin/kv/duck.state") {
        if (req.method === "GET") {
          return kv["duck.state"] ? send(200, { value: kv["duck.state"] }) : send(404, { error: "not_found" });
        }
        if (req.method === "PUT") {
          kv["duck.state"] = body.value;
          return send(200, { ok: true });
        }
      }
      if (url.pathname === "/api/plugin/notifications") {
        notes.push(body);
        return send(202, { ok: true });
      }
      if (url.pathname === "/api/plugin/config") return send(200, { values: {} });
      if (url.pathname === "/api/admin/plugins/duck.sync.ducklog/config") {
        if (req.method === "PUT") {
          Object.assign(adminValues, body.values || {});
          return send(200, { ok: true });
        }
        return send(200, { values: adminValues });
      }
      if (url.pathname.startsWith("/api/admin/plugins/")) return send(401, { error: "AUTH_REQUIRED" });
      if (url.pathname === "/oauth/device/code") {
        const n = issued.length + 1;
        const d = { device_code: `dc-u${n}`, user_code: `UCU${n}`, token: `tok-${n}`, codeClient: String(req.headers["trakt-api-key"] || "") };
        issued.push(d);
        return send(200, {
          device_code: d.device_code,
          user_code: d.user_code,
          verification_url: "https://ducklog.example/activate",
          interval: 5,
          expires_in: deviceExpiresIn,
        });
      }
      if (url.pathname === "/oauth/device/token") {
        const d = issued.find((x) => x.device_code === body.code);
        if (d) d.tokenClient = String(req.headers["trakt-api-key"] || "");
        if (authorized && d) {
          return send(200, {
            access_token: d.token,
            token_type: "bearer",
            expires_in: 3600,
            refresh_token: `rt-${d.token}`,
            scope: "public",
          });
        }
        return send(400, { error: "authorization_pending" });
      }
      if (url.pathname === "/users/me") {
        const tok = auth.replace(/^Bearer\s+/i, "");
        return send(200, { username: `duck-${tok}` });
      }
      if (url.pathname.startsWith("/scrobble/") || url.pathname === "/sync/history") {
        calls.push({ path: url.pathname, auth, body });
        if (url.pathname === "/sync/history") return send(201, { added: { movies: 1 } });
        return send(201, { action: "scrobble", watched: true });
      }
      send(404, { error: "not_found" });
    });
  });
  await new Promise((r) => mock.listen(0, "127.0.0.1", r));
  const mockBase = `http://127.0.0.1:${mock.address().port}`;
  const cfg = {
    client_id: "selftest-client",
    auto_device_login: true,
    pairing_action: true,
    pairing_user: "alice",
    unmapped_use_default: false,
    fbz_base_url: mockBase,
    auth_domain: mockBase,
    api_domain: mockBase,
    fbz_admin_token: "bad-admin-token",
    progress_throttle_minutes: 0,
    history_dedupe_minutes: 0,
  };
  const send = async (handler, hookEvent, request, extra = {}) => {
    const res = await fetch(`${BASE}/hook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-FBZ-Plugin-Secret": SECRET,
        "X-FBZ-Plugin-Token": "host-token",
      },
      body: JSON.stringify({
        invocation: "async",
        pluginId: "duck.sync.ducklog",
        hookEvent,
        handler,
        config: cfg,
        request,
        ...extra,
      }),
    });
    return await res.json();
  };
  const tick = () => send("sync.tick", "scheduler.tick", {});

  await tick();
  check("指定用户取码：通知标题带用户名与码", notes.length === 1 && /UCU1/.test(notes[0].title || "") && /alice/.test(notes[0].title || ""), notes);
  check("指定用户取码：设备码挂在该用户名下", kv["duck.state"]?.account_devices?.["name:alice"]?.user_code === "UCU1", kv["duck.state"]?.account_devices);
  check("指定用户取码：不污染默认账号", !kv["duck.state"]?.device, kv["duck.state"]?.device);
  check(
    "配置页配对码按用户逐行写回（名字：码）",
    /alice/.test(adminValues.pairing_code || "") && /UCU1/.test(adminValues.pairing_code || "") && /待激活/.test(adminValues.pairing_state || ""),
    { code: adminValues.pairing_code, state: adminValues.pairing_state },
  );
  await tick();
  check("指定用户取码：配置卡 true 不重复换码/通知", notes.length === 1 && kv["duck.state"]?.account_devices?.["name:alice"]?.user_code === "UCU1", notes.length);

  authorized = true;
  await tick();
  const alice = kv["duck.state"]?.accounts?.["name:alice"];
  check("用户取码成功后写入该用户账号令牌", alice?.access_token === "tok-1" && Boolean(alice?.refresh_token), alice);
  check("记录 Ducklog 账号名", alice?.ducklog_user === "duck-tok-1", alice?.ducklog_user);
  check("授权成功通知只推一次", notes.length === 2 && /授权成功（alice）/.test(notes[1]?.title || ""), notes.map((n) => n.title));
  await tick();
  check("用户授权后不再重复通知", notes.length === 2, notes.length);

  const uuidA = "8228294f-996e-42f6-99e4-f37e80cd2f72";
  const stopAlice = await send(
    "playback.stop",
    "playback.stopped",
    {
      item: { id: "item-m1", itemType: "Movie", title: "沙丘", providerIds: { Tmdb: "438631" } },
      userId: uuidA,
      username: "alice",
      positionTicks: 92000000000,
      runtimeTicks: 93000000000,
    },
  );
  const callAlice = calls[calls.length - 1];
  check(
    "alice 的播放用 alice 自己的令牌上报",
    callAlice?.path === "/scrobble/stop" && callAlice?.auth === "Bearer tok-1" && stopAlice?.result?.ok !== false,
    { callAlice, result: stopAlice?.result },
  );
  check("用户名配对的账号补上了 userId", kv["duck.state"]?.accounts?.["name:alice"]?.user_id === uuidA, kv["duck.state"]?.accounts?.["name:alice"]?.user_id);

  const histAlice = await send("history.played", "user.item.played", {
    item: { id: "item-m2", itemType: "Movie", title: "盗梦空间", providerIds: { Tmdb: "27205" } },
    userId: uuidA,
    username: "alice",
    played: true,
  });
  const callHist = calls[calls.length - 1];
  check(
    "alice 的「标记已看」也走 alice 的令牌",
    callHist?.path === "/sync/history" && callHist?.auth === "Bearer tok-1" && histAlice?.result?.ok === true,
    { callHist, result: histAlice?.result },
  );

  const before = calls.length;
  const bobStop = await send("playback.stop", "playback.stopped", {
    item: { id: "item-m3", itemType: "Movie", title: "未知用户影片", providerIds: { Tmdb: "501" } },
    userId: "11111111-2222-3333-4444-555555555555",
    username: "bob",
    positionTicks: 50000000000,
    runtimeTicks: 93000000000,
  });
  check("未配对用户按策略跳过（不上报）", bobStop?.result?.skipped === "unmapped_user" && calls.length === before, bobStop?.result);

  // 改回沿用默认账号：未配对用户用默认令牌
  cfg.unmapped_use_default = true;
  kv["duck.state"].access_token = "default-tok";
  kv["duck.state"].expires_at = new Date(Date.now() + 3600 * 1000).toISOString();
  const bobStop2 = await send("playback.stop", "playback.stopped", {
    item: { id: "item-m4", itemType: "Movie", title: "默认账号影片", providerIds: { Tmdb: "502" } },
    userId: "11111111-2222-3333-4444-555555555555",
    username: "bob",
    positionTicks: 50000000000,
    runtimeTicks: 93000000000,
  });
  const callBob = calls[calls.length - 1];
  check(
    "未配对用户在策略允许时沿用默认账号",
    callBob?.path === "/scrobble/stop" && /^Bearer /.test(callBob?.auth || "") && callBob?.auth !== "Bearer tok-1" && bobStop2?.result?.ok === true,
    { callBob, result: bobStop2?.result },
  );

  // 换一个目标用户（填用户 ID）→ 新开一个设备码，不影响 alice
  cfg.pairing_user = "11111111-2222-3333-4444-555555555555";
  await tick();
  check(
    "改填用户 ID 也能取码（按 id 建账号）",
    kv["duck.state"]?.account_devices?.["id:11111111-2222-3333-4444-555555555555"]?.user_code === "UCU2",
    kv["duck.state"]?.account_devices,
  );
  check("换目标用户后才推新通知", notes.length === 3 && /UCU2/.test(notes[2]?.title || ""), notes.map((n) => n.title));

  // 每用户单独建了 Ducklog 应用时：可填该用户专用 Client ID（留空沿用全局）
  cfg.pairing_user = "carol";
  cfg.pairing_client_id = "carol-client";
  await tick();
  const dCarol = issued[issued.length - 1];
  check("指定用户的专用 Client ID 用于申请设备码", /UCU3/.test(dCarol?.user_code || "") && dCarol?.codeClient === "carol-client", dCarol);
  await tick();
  check(
    "专用 Client 账号令牌兑换也用该 Client",
    dCarol?.tokenClient === "carol-client" &&
      kv["duck.state"]?.accounts?.["name:carol"]?.access_token === "tok-3" &&
      kv["duck.state"]?.accounts?.["name:carol"]?.client_id === "carol-client",
    { dCarol, carol: kv["duck.state"]?.accounts?.["name:carol"] },
  );
  check("未填专用 Client 的账号仍用全局 Client", issued[0]?.codeClient === "selftest-client" && issued[0]?.tokenClient === "selftest-client", issued[0]);

  // 一次给多个新人取码（逗号/空格分隔），已绑定的自动跳过
  authorized = false;
  cfg.pairing_user = "alice, dave  erin";
  cfg.pairing_client_id = "";
  const beforeMulti = notes.length;
  const multiTick = await tick();
  const devs = kv["duck.state"]?.account_devices || {};
  check("多人取码：一次给名单里未绑定的用户各发一枚码", Boolean(devs["name:dave"]?.user_code) && Boolean(devs["name:erin"]?.user_code), Object.keys(devs));
  check("多人取码：已绑定的用户自动跳过", multiTick?.result?.account_devices?.["name:alice"]?.skipped === "already_bound" && !devs["name:alice"], multiTick?.result?.account_devices?.["name:alice"]);
  check(
    "多人取码：每人一条带用户名的通知",
    notes.length === beforeMulti + 2 && notes.slice(-2).some((n) => /dave/.test(n.title || "")) && notes.slice(-2).some((n) => /erin/.test(n.title || "")),
    notes.slice(-2).map((n) => n.title),
  );
  check(
    "多人配对码都写进配置页（每人一行）",
    (adminValues.pairing_code || "").split("\n").filter((l) => /dave|erin/.test(l)).length === 2,
    adminValues.pairing_code,
  );
  check("已绑定用户列入配置页已绑定名单", /alice/.test(adminValues.user_accounts || "") && /dave/.test(adminValues.user_accounts || ""), adminValues.user_accounts);
  const beforeMultiAgain = notes.length;
  await tick();
  check("多人名单卡在 true 时不重复发码/通知", notes.length === beforeMultiAgain && Boolean(kv["duck.state"]?.account_devices?.["name:dave"]), notes.length);

  // 不在名单里、但没绑定的用户：auto_pair_new_users 打开时首次播放自动取码
  authorized = true;
  cfg.pairing_action = false;
  cfg.pairing_user = "";
  cfg.auto_pair_new_users = true;
  cfg.unmapped_use_default = false;
  await tick();
  const uuidG = "22222222-2222-2222-2222-222222222222";
  const ginaStop = await send("playback.stop", "playback.stopped", {
    item: { id: "item-g1", itemType: "Movie", title: "自动取码影片", providerIds: { Tmdb: "601" } },
    userId: uuidG,
    username: "gina",
    positionTicks: 10000000000,
    runtimeTicks: 93000000000,
  });
  check("自动取码：未配对用户的事件按策略跳过但排队", ginaStop?.result?.skipped === "unmapped_user" && Boolean(kv["duck.state"]?.auto_pair_queue?.[`id:${uuidG}`]), kv["duck.state"]?.auto_pair_queue);
  const beforeGina = notes.length;
  await tick();
  check("自动取码：下一轮给该用户出码", kv["duck.state"]?.account_devices?.[`id:${uuidG}`]?.user_code && notes.length === beforeGina + 1 && /gina/.test(notes[notes.length - 1]?.title || ""), notes[notes.length - 1]);
  await tick();
  check("自动取码：授权成功后建好账号令牌", Boolean(kv["duck.state"]?.accounts?.[`id:${uuidG}`]?.access_token), kv["duck.state"]?.accounts?.[`id:${uuidG}`]);
  await tick();
  check("自动取码：绑定后清出队列", !kv["duck.state"]?.auto_pair_queue?.[`id:${uuidG}`], kv["duck.state"]?.auto_pair_queue);

  // 超时未输入配对码：该用户的待配对信息自动清空
  authorized = false;
  cfg.auto_pair_new_users = false;
  cfg.pairing_action = false;
  cfg.pairing_user = "";
  await tick();
  deviceExpiresIn = 1;
  cfg.pairing_user = "henry";
  cfg.pairing_action = true;
  await tick();
  check(
    "超时场景：先为 henry 生成配对码并建账号占位",
    Boolean(kv["duck.state"]?.account_devices?.["name:henry"]?.user_code) && Boolean(kv["duck.state"]?.accounts?.["name:henry"]),
    { devs: Object.keys(kv["duck.state"]?.account_devices || {}), accounts: Object.keys(kv["duck.state"]?.accounts || {}) },
  );
  await sleep(1300);
  deviceExpiresIn = 600;
  const beforeHenry = notes.length;
  await tick();
  check(
    "超时未输入：清空该用户待配对信息（设备码与未绑定账号占位都删掉）",
    !kv["duck.state"]?.account_devices?.["name:henry"] &&
      !kv["duck.state"]?.accounts?.["name:henry"] &&
      notes.length === beforeHenry,
    { devs: Object.keys(kv["duck.state"]?.account_devices || {}), accounts: Object.keys(kv["duck.state"]?.accounts || {}) },
  );
  check(
    "超时清空后配置页配对码不再列出该用户",
    !/henry/.test(adminValues.pairing_code || "") && /henry/.test(adminValues.pairing_state || ""),
    { code: adminValues.pairing_code, state: adminValues.pairing_state },
  );

  // 待配对占位（已排自动配对但还没输码）不应把该用户的播放丢掉：允许默认账号时回落到默认账号
  cfg.unmapped_use_default = true;
  cfg.auto_pair_new_users = false;
  cfg.pairing_action = true;
  cfg.pairing_user = "ivan";
  await tick();
  check(
    "待配对占位：为 ivan 建了占位但没有令牌",
    Boolean(kv["duck.state"]?.account_devices?.["name:ivan"]?.user_code) && !kv["duck.state"]?.accounts?.["name:ivan"]?.access_token,
    { acc: kv["duck.state"]?.accounts?.["name:ivan"], dev: kv["duck.state"]?.account_devices?.["name:ivan"] },
  );
  cfg.pairing_action = false;
  const beforeIvan = calls.length;
  const ivanStop = await send("playback.stop", "playback.stopped", {
    item: { id: "item-i1", itemType: "Movie", title: "占位回退影片", providerIds: { Tmdb: "702" } },
    userId: "33333333-3333-3333-3333-333333333333",
    username: "ivan",
    positionTicks: 50000000000,
    runtimeTicks: 93000000000,
  });
  const callIvan = calls[calls.length - 1];
  check(
    "待配对占位 + 允许默认账号：事件回落默认账号同步而非跳过",
    calls.length === beforeIvan + 1 &&
      callIvan?.path === "/scrobble/stop" &&
      callIvan?.auth !== "Bearer tok-1" &&
      ivanStop?.result?.ok !== false &&
      !ivanStop?.result?.skipped,
    { callIvan, result: ivanStop?.result },
  );
  cfg.unmapped_use_default = false;
  const ivanStop2 = await send("playback.stop", "playback.stopped", {
    item: { id: "item-i2", itemType: "Movie", title: "占位跳过影片", providerIds: { Tmdb: "703" } },
    userId: "33333333-3333-3333-3333-333333333333",
    username: "ivan",
    positionTicks: 50000000000,
    runtimeTicks: 93000000000,
  });
  check("待配对占位 + 关闭默认账号：仍按 account_not_bound 跳过", ivanStop2?.result?.skipped === "account_not_bound", ivanStop2?.result);

  mock.closeAllConnections?.();
  mock.close();
}

async function liveChecks() {
  const clientId = process.env.DUCKLOG_CLIENT_ID;
  const token = process.env.DUCKLOG_ACCESS_TOKEN;
  if (!clientId || !token) {
    console.log("\nSKIP  真实上游校验（未提供 DUCKLOG_CLIENT_ID / DUCKLOG_ACCESS_TOKEN）");
    return;
  }
  const headers = { "trakt-api-key": clientId, "trakt-api-version": "2", Authorization: `Bearer ${token}` };
  const me = await fetch(`${API}/users/me?extended=full`, { headers, signal: AbortSignal.timeout(10000) });
  const meText = await me.text();
  check("真实 API：GET /users/me", me.ok, `${me.status} ${meText.slice(0, 200)}`);
  if (me.ok) {
    try {
      const j = JSON.parse(meText);
      console.log(`      -> 账号 ${j.username || j.user?.username || "?"}`);
    } catch {}
  }

  const acts = await fetch(`${API}/sync/last_activities`, { headers, signal: AbortSignal.timeout(10000) });
  check("真实 API：GET /sync/last_activities", acts.ok, acts.status);
}

try {
  console.log(`插件自检 @ ${PLUGIN_DIR}\n`);
  await localChecks();
  await hostChecks();
  await multiUserChecks();
  await liveChecks();
} catch (err) {
  console.log(`FAIL  自检异常：${err.message}`);
  results.push({ name: "自检异常", ok: false });
} finally {
  child.kill("SIGKILL");
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length && serverLog.trim()) console.log(`\n--- 插件日志 ---\n${serverLog.slice(0, 2000)}`);
process.exit(failed.length ? 1 : 0);
