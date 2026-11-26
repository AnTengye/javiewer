# 一键 NAS 后台大小过滤

油猴脚本 2.8.5 起，一键 NAS 使用 `qbit-upload filter-torrents` 的后台过滤流程。添加成功后显示“已提交”，可以关闭网页，不需要等待磁力元数据。2.9.0 起新增「一键NAS（生字幕）」按钮，在保留后台大小过滤的同时附加 AI 字幕队列标签。

使用前需运行 NAS 后台过滤服务，并让 `torrent_filter.tag` 使用 `filter-small`。文件大小阈值由该服务的 `torrent_filter.min_size_mb` 配置，浏览器不读取或固定阈值。若需使用「一键NAS（生字幕）」，后台还需配置消费 `ai-sub` 标签的音频提取与 AI 字幕队列服务。

在油猴菜单“设置 NAS qBittorrent 地址”中填写 WebUI 地址。支持反向代理路径，认证沿用现有 WebUI 登录或访问控制。

操作栏提供两个提交入口（同一行内提交期间会同时锁定防连点）：

- **一键NAS**：提交 `tags = filter-small`，仅触发后台按配置大小过滤。
- **一键NAS（生字幕）**：提交 `tags = filter-small,ai-sub`，下载完成后由后台自动提取音频并加入 AI 字幕队列。

入口先检查 `/api/v2/app/version`，支持 qBittorrent 4.5+ 和 5.x。随后在同一次 `POST /api/v2/torrents/add` 请求中提交：

| 字段 | 值 |
| --- | --- |
| `urls` | 当前磁力链接 |
| `tags` | 一键NAS：`filter-small`；一键NAS（生字幕）：`filter-small,ai-sub` |
| `stopCondition` | `MetadataReceived` |
| 4.x：`paused` / 5.x：`stopped` | `false` |

## 重复磁力原地补标（仅「一键NAS（生字幕）」）

若点击「一键NAS（生字幕）」时 `POST /api/v2/torrents/add` 返回 `Fails.`（例如该磁力之前已通过「一键NAS」或手动方式添加），且磁力链接包含 40 位十六进制 `btih` infohash：

1. 脚本会调用 `GET /api/v2/torrents/info?hashes=<hash>` 核实任务是否已存在于 qBittorrent；
2. 若返回数组中存在匹配的 `hash`，则直接调用 `POST /api/v2/torrents/addTags`（`hashes=<hash>&tags=ai-sub`）为已有任务原地补打 `ai-sub` 标签并显示“已提交”；
3. 若未查到对应任务（或为 32 位 base32 磁力），则按原逻辑提示“添加失败”。

qBittorrent 先获取元数据，收到后停止；NAS 后台服务完成筛选和回读核验后启动下载。入口只确认添加成功，不轮询元数据，也不直接启动下载。后台服务未运行时，任务会在元数据到达后保持停止。

版本不支持、无法确认版本、添加失败时显示“添加失败”，不会退回普通下载流程。这里仅支持磁力提交；上传 `.torrent` 文件需以停止状态添加。
