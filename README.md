# FBZ 插件集合

为 [FBZ](https://doc.videohack.shop/developers/) 媒体服务器编写的第三方插件，遵循官方插件规范：ZIP 根目录仅含 `manifest.json` + `server.mjs`，`runtime: "http"`。

| 插件 ID | 名称 | 版本 | Hook | 说明 |
| --- | --- | --- | --- | --- |
| `duck.sync.ducklog` | Ducklog 观影同步 | 1.2.6 | 7 | 播放/标记已看同步到 Ducklog，令牌自动续期 |

## 仓库结构

```
.
├── ducklog-sync/            # 插件源码
│   ├── manifest.json        # ZIP 根目录必需
│   ├── server.mjs           # 插件 HTTP 服务入口（ZIP 根目录必需）
│   ├── selftest.mjs         # 离线自检
│   └── 使用教程.md
└── releases/                # 可直接安装的发行包
    └── duck.sync.ducklog-1.2.6.zip
```

## 安装（两步）

完整逐步说明见 [ducklog-sync/使用教程.md](ducklog-sync/使用教程.md) 附录 B。

### 步骤 1：装插件包

FBZ 只托管官方签名包，第三方包需要先放开未签名限制。在 `docker-compose.yml` 的 `fbz.environment` 下加一行后重建：

```yaml
      PLUGIN_ALLOW_UNSIGNED: "true"
```

然后 FBZ 后台 → 扩展中心 → 上传 `releases/` 下的 ZIP → `approve` → `activate` → `enable`。

### 步骤 2：启动插件进程

`--restart unless-stopped` 保证开机自启、崩溃重启，不需要 cron 看门狗，也不需要共享网络命名空间：

```bash
# 把 DATA 改成你 fbz compose 里 ./data 的绝对路径
DATA=/vol1/1000/docker/fbz/data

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

镜像复用 `94xhzy/fbz:latest`（自带 node），命令自动挑选版本号最大的解包目录，所以升级插件包后只需 `docker restart ducklog-sync`。

### 步骤 3：确认能通

```bash
curl -s http://127.0.0.1:19190/health
# {"ok":true,"pluginId":"duck.sync.ducklog","version":"1.2.6"}

docker exec fbz curl -s http://host.docker.internal:19190/health
```

若 FBZ 配了 `HTTP_PROXY`，必须把 `host.docker.internal` 加进 `NO_PROXY`，否则 Hook 派发会报 `plugin HTTP endpoint returned 502`。

## Ducklog 观影同步

- 播放事件 → Ducklog scrobble；播放到 92% 进历史，30% 只留续播（阈值由 Ducklog 服务端判定，插件不写死）。
- `stop` 事件没有位置时用 `lastKnownProgress` 兜底，不再造假 0.1%。
- 「标记已看」去重走 KV `duck.history_seen`，默认 24h、可调可关、跨重启保留。
- 令牌免维护：刷新单飞锁 + 轮换持久化 + 并发对齐，`refresh_token` 轮换后自动落盘。
- 配对码在插件配置页直接可见（走管理员 API Token 回写）。
- 真实播放事件只带 `itemId`，插件沿 parent 链向上爬最多 4 层补出 TMDB / 季集 / 时长。

详细配置与排障见 [ducklog-sync/使用教程.md](ducklog-sync/使用教程.md)。

## 自检

离线自检，无需连接宿主与网络：

```bash
cd ducklog-sync && node selftest.mjs
```

## 许可

仅供个人使用，未附带授权条款。
