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
