# FBZ 插件集合

为 [FBZ](https://doc.videohack.shop/developers/) 媒体服务器编写的第三方插件，遵循官方插件规范：ZIP 根目录仅含 `manifest.json` + `server.mjs`，`runtime: "http"`。

| 插件 ID | 名称 | 版本 | Hook | 说明 |
| --- | --- | --- | --- | --- |
| `duck.sync.ducklog` | Ducklog 观影同步 | 1.2.14 | 8 | 播放/标记已看同步到 Ducklog，令牌自动续期，**FBZ ≥0.2.57 宿主自动托管、无需独立容器**；1.2.12 起支持多用户（按 FBZ 用户各自绑定 Ducklog 账号；1.2.14 支持一次多人 / 自动取码） |

## 仓库结构

```
.
├── ducklog-sync/            # 插件源码
│   ├── manifest.json        # ZIP 根目录必需（含 exec：宿主托管用）
│   ├── server.mjs           # 插件 HTTP 服务入口（ZIP 根目录必需）
│   ├── selftest.mjs         # 离线自检
│   └── 使用教程.md
└── releases/                # 可直接安装的发行包
    └── duck.sync.ducklog-1.2.14.zip
```

## 安装（FBZ 0.2.57+：装包即可，不用容器）

`manifest.json` 已声明：

```json
"exec": { "kind": "node", "script": "server.mjs" }
```

FBZ 0.2.57 起内置 `FirstPartyPluginSupervisor` 会读取它，在 FBZ 容器内用 node 自动拉起插件（分配 `127.0.0.1` 随机端口 + 独立 `FBZ_PLUGIN_SECRET`，负责 `/health` 探活与重启），**不再需要 `docker run` 一个 ducklog-sync 容器**。

1. FBZ 后台 → 扩展中心 → 上传 `releases/` 下的 ZIP
2. 审批并确认「高风险宿主进程插件」风险（API：`{"riskAcknowledged":true}`）
3. 启用，宿主自动拉起进程，确认：

```bash
curl -s http://127.0.0.1:8080/api/admin/plugins/duck.sync.ducklog/runtime \
  -H "Authorization: Bearer <管理员会话 token>"
# "status":"running", "healthy":true, "listenAddr":"127.0.0.1:<随机端口>"
```

> 没有匹配到市场签名时，`docker-compose.yml` 的 `fbz.environment` 里仍需 `PLUGIN_ALLOW_UNSIGNED: "true"`（否则宿主拒绝未签名包）。
> 受托管进程的环境由宿主 `env_clear()` 后只注入最小白名单，**不含 `HTTP_PROXY`**——你的网络若要经代理才能访问 Ducklog，请改用下面「旧版 FBZ：独立容器」。

完整逐步说明见 [ducklog-sync/使用教程.md](ducklog-sync/使用教程.md) 附录 B。

## 旧版 FBZ（≤0.2.56）：独立容器

旧版没有插件进程托管，需要手动跑一个容器（`--restart unless-stopped`）：

```bash
DATA=/vol1/1000/docker/fbz/data   # 改成你 fbz compose 里 ./data 的绝对路径

docker run -d --name ducklog-sync \
  --restart unless-stopped \
  -p 19190:19190 \
  --add-host host.docker.internal:host-gateway \
  -e FBZ_PLUGIN_BIND=0.0.0.0:19190 \
  -e FBZ_BASE_URL=http://host.docker.internal:8080 \
  -v "$DATA":/data:ro \
  --entrypoint sh \
  94xhzy/fbz:latest -c \
  'exec node "$(ls -d /data/plugin-packages/extracted/duck.sync.ducklog/*/ | sort -V | tail -1)server.mjs"'
```

镜像复用 `94xhzy/fbz:latest`（自带 node）。若 FBZ 配了 `HTTP_PROXY`，把 `host.docker.internal` 加进 `NO_PROXY`，否则 Hook 派发会报 `plugin HTTP endpoint returned 502`。

**升级到 0.2.57+ 后记得停掉旧容器**（`docker rm -f ducklog-sync`），否则同一事件会被两个进程重复处理。

## Ducklog 观影同步

- 播放事件 → Ducklog scrobble；`/scrobble/stop` 到阈值（默认 80%）Ducklog 自动记历史，插件不再重复写 `/sync/history`；`playback.stopped` + `playback.scrobble` 的重复 stop 已去重。
- `playback.unpaused` → `/scrobble/start`，暂停/恢复后「正在观看」进度能续上。
- `stop` 事件没有位置时用 `lastKnownProgress` 兜底，不再造假 0.1%。
- 「标记已看」去重走 KV `duck.history_seen`，默认 24h、可调可关、跨重启保留。
- 令牌免维护：刷新单飞锁 + 轮换持久化 + 并发对齐，`refresh_token` 轮换后自动落盘。
- 配对码在插件配置页直接可见（走管理员 API Token 回写）；管理员令牌必须用 `/admin/api-tokens` 生成的 `admin` scope API Token。
- 真实播放事件只带 `itemId`，插件沿 parent 链向上爬最多 4 层补出 TMDB / 季集 / 时长。
- 受托管模式下宿主给的是 `x-fbz-host-base-url: http://0.0.0.0:8080`，插件会归一化成 `http://127.0.0.1:8080` 再访问宿主 API。

详细配置与排障见 [ducklog-sync/使用教程.md](ducklog-sync/使用教程.md)。

## 自检

离线自检，无需连接宿主与网络：

```bash
cd ducklog-sync && node selftest.mjs
```

## 许可

仅供个人使用，未附带授权条款。
