# FBZ 插件集合

为 [FBZ](https://doc.videohack.shop/developers/) 媒体服务器编写的第三方插件，遵循官方插件规范：ZIP 根目录仅含 `manifest.json` + `server.mjs`，`runtime: "http"`，通过 sidecar 容器与宿主同回环命名空间通信。

| 插件 ID | 名称 | 版本 | Hook | 说明 |
| --- | --- | --- | --- | --- |
| `duck.sync.ducklog` | Ducklog 观影同步 | 1.2.5 | 7 | 播放/标记已看同步到 Ducklog，令牌自动续期 |

## 仓库结构

```
.
├── ducklog-sync/            # 插件源码
│   ├── manifest.json        # ZIP 根目录必需
│   ├── server.mjs           # 插件 HTTP 服务入口（ZIP 根目录必需）
│   ├── selftest.mjs         # 离线自检
│   └── 使用教程.md
└── releases/                # 可直接安装的发行包
    └── duck.sync.ducklog-1.2.5.zip
```

## 安装

FBZ 后台 → 扩展中心 → 插件 → 上传 `releases/` 下的 ZIP，然后依次 `approve` → `activate` → `enable`。

插件作为 sidecar 容器运行，必须与 FBZ 主容器共享回环网络：

```bash
docker run -d --name ducklog-sync \
  --network container:fbz \
  -v <插件数据目录>:/app:ro \
  -e FBZ_PLUGIN_BIND=127.0.0.1:19190 \
  94xhzy/fbz:latest \
  /usr/local/bin/node /app/server.mjs
```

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
