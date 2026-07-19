# MultiCut

一个本地优先、也可作为私有云 API 运行的微信公众号全文剪藏工具。它不把“后端能否碰巧抓到微信页面”当成唯一通路，而是支持服务端直抓、用户浏览器渲染页和保存 HTML 多级回退，先保存完整归档，再把内容投递到 Notion、印象笔记或 Evernote。云端模式可由 OpenClaw 安全调用。

## 已经能做什么

- Chrome / Edge 扩展读取当前微信公众号文章的标题、公众号、作者、时间、正文和懒加载图片。
- 后端直抓公开微信文章；遇到验证码或异常页会明确要求改用扩展，不会把空页面当作成功。
- 把图片下载到本机，按响应的真实 MIME 保存，并记录 SHA-256、原始 URL 和失败原因。
- 图片遇到超时或临时 5xx 会自动重试；仍失败时可在首页一键补抓，不需要重存正文。
- 每篇文章同时生成可离线阅读的 HTML、Markdown、结构化 JSON、资源目录和完整性清单。
- 扩展可额外保存浏览器生成的 MHTML 高保真快照，用于保留复杂交互页面的原貌。
- 通过 Notion 官方 API 创建页面、分块写入长文并上传本地图片；支持限流退避、断点对账、并发锁和防重复 marker。
- 生成包含内嵌图片资源的标准 ENEX；WebP / AVIF / BMP 会转换成兼容格式，超长正文自动分卷而不截断。
- 导入用户已经保存下来的 HTML，作为微信内置浏览器或旧文章的最后兜底。
- 同一正文按内容哈希去重；第三方转存失败不会影响本地文章。
- 独立的安全云端模式：健康检查以外全部强制 Bearer Token，精确校验 Host，默认关闭 CORS、本机控制台、配对码和在线修改凭证。
- 附带 Docker 单实例部署文件和可直接安装的 OpenClaw skill。

## 三分钟开始使用

要求 Node.js 22.13 或更高版本。

首次从 GitHub 安装：

```bash
git clone https://github.com/ljp215/multicut.git
cd multicut
npm ci
```

在 macOS 上，最省事的方式是双击 `start-multicut.command`：首次运行会安装依赖，随后自动打开首页。

也可以在终端运行：

```bash
npm install
npm start
```

然后打开 [http://127.0.0.1:3210](http://127.0.0.1:3210)。首次启动会自动创建仅限本机使用的 `config.local.json` 和随机配对码；两者都已加入 `.gitignore`。

### 安装浏览器扩展

1. 打开 Chrome 的 `chrome://extensions` 或 Edge 的 `edge://extensions`。
2. 开启“开发者模式”，点击“加载已解压的扩展程序”。
3. 选择本项目的 `extension/` 目录。
4. 在 MultiCut 首页复制配对码，打开扩展设置，粘贴并保存。
5. 在任意 `mp.weixin.qq.com` 文章页点击 MultiCut 图标，再点“保存全文和图片”。

配对码只保存在本机 `config.local.json` 和浏览器扩展的 local storage，不会同步到云端，也不会进入 Git。

## 云端运行与 OpenClaw

云端不能简单把本地监听地址改成 `0.0.0.0`。MultiCut 提供显式 `cloud` 模式：要求至少 32 字节的 API Token 和 Host 白名单；除 `/api/health` 外所有 API 无论是否带 `Origin` 都必须通过 Bearer 鉴权；网页控制台、配对码和在线写入 Notion 凭证在云端关闭。

### OpenClaw 和 MultiCut 在同一台主机（推荐）

同机部署不需要公网域名。让 MultiCut 只从宿主机回环地址提供服务，OpenClaw 使用 `http://127.0.0.1:3210` 调用即可：

```text
OpenClaw ── http://127.0.0.1:3210 ──> MultiCut
```

1. 安装依赖：

   ```bash
   npm ci
   ```

2. 生成一个 32 字节随机 Token。下面命令输出 64 个十六进制字符，不要把真实结果提交到 Git 或发送到聊天中：

   ```bash
   openssl rand -hex 32
   ```

   如果没有 OpenSSL，可以使用：

   ```bash
   node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
   ```

3. 复制环境变量模板并填入刚生成的 Token：

   ```bash
   cp .env.example .env
   chmod 600 .env
   ```

   `.env` 中用于同机部署的核心值应为：

   ```text
   MULTICUT_MODE=cloud
   MULTICUT_HOST=127.0.0.1
   MULTICUT_PORT=3210
   MULTICUT_ALLOWED_HOSTS=127.0.0.1
   MULTICUT_API_TOKEN=<刚才生成的 Token>
   ```

4. 在 OpenClaw 的秘密管理或宿主进程环境中设置同一个 Token：

   ```text
   MULTICUT_URL=http://127.0.0.1:3210
   MULTICUT_API_TOKEN=<与服务端完全相同的 Token>
   ```

5. 在终端 A 直接用 Node.js 启动 MultiCut：

   ```bash
   node --env-file=.env src/server.js
   ```

   在终端 B 载入相同环境并验证：

   ```bash
   set -a
   source .env
   set +a
   curl -fsS -H 'Host: 127.0.0.1' http://127.0.0.1:3210/api/health
   curl -fsS -X POST \
     -H "Authorization: Bearer $MULTICUT_API_TOKEN" \
     http://127.0.0.1:3210/api/auth-check
   ```

   `npm start` 本身不会自动读取 `.env`。生产环境也可以由 systemd、OpenClaw 的宿主进程管理器或秘密管理器直接注入这些变量后再运行 `npm start`。

`MULTICUT_URL` 必须是服务根地址，不要加 `/api` 或 `/api/capture-url`。如果 OpenClaw 自己运行在独立 Docker 容器里，容器内的 `127.0.0.1` 指向容器自身；此时应使用共享网络和 HTTPS 私有入口，详见 [docs/cloud-openclaw.md](docs/cloud-openclaw.md)。

### 使用 Docker Compose

仓库的 `compose.yaml` 只把端口发布到宿主机 `127.0.0.1:3210`，不会直接暴露到公网。复制 `.env.example` 为 `.env`，填入随机 Token 后启动：

```bash
cp .env.example .env
chmod 600 .env
docker compose up -d --build
docker compose ps
```

`.env` 已被 Git 和 Docker 构建上下文忽略。归档保存在 Compose 中逻辑名为 `multicut-data` 的持久卷里；实际卷名通常会带 Compose 项目前缀，可以用 `docker volume ls` 确认。升级或重建容器不会自动删除该卷。

### 安装 OpenClaw skill

在仓库根目录运行：

```bash
openclaw skills install ./openclaw/multicut --as multicut
```

随后可以让 OpenClaw 执行：

```text
把这篇微信公众号文章剪藏下来：<文章 URL>
把这篇微信公众号文章剪藏并转存到 Notion：<文章 URL>
```

也可以直接验证 skill 使用的客户端：

```bash
node openclaw/multicut/scripts/multicut.mjs \
  'https://mp.weixin.qq.com/s/ARTICLE_ID'

node openclaw/multicut/scripts/multicut.mjs \
  'https://mp.weixin.qq.com/s/ARTICLE_ID' --notion
```

直抓遇到微信验证页时，可以把浏览器已经完整显示的页面保存为 HTML，再使用：

```bash
node openclaw/multicut/scripts/multicut.mjs \
  'https://mp.weixin.qq.com/s/ARTICLE_ID' \
  --html-file '/private/path/article.html' \
  --notion
```

不要把 3210 端口直接公开到公网。需要跨主机访问时，应放在 HTTPS 反向代理、Tailnet 或私有隧道之后。当前归档索引和锁按单进程设计，只运行一个 MultiCut 副本。

## 使用哪条剪藏通道

| 情况 | 推荐通道 |
| --- | --- |
| 文章已经在 Chrome / Edge 正常显示 | 浏览器扩展，默认且最稳定 |
| 公开文章、没有触发微信风控 | 首页粘贴 URL，最快 |
| 只能在微信内置浏览器打开 | “网页另存为”后导入 HTML，或转到桌面浏览器打开 |
| 复杂交互、轮播、视频、Canvas | 规范化正文 + 扩展 MHTML 快照 |
| 微信要求人机验证 | 由用户在浏览器完成验证，再用扩展保存 |
| 文章已删除且本机没有任何旧副本 | 无法合法恢复全文；MultiCut 会明确报告不可用 |

MultiCut 不批量枚举公众号历史，不上传 Cookie，也不尝试绕过验证码。

## 配置 Notion

1. 在 Notion 创建一个 internal integration，并授予 Read Content 与 Insert Content 能力。
2. 在 Notion 中把目标父页面分享给这个 integration。
3. 在 MultiCut 首页展开“连接 Notion”，填写 integration token 和目标父页面 URL，点击保存。凭证立即生效，不需要重启。

如果希望用文件或环境变量管理，也可以编辑本机的 `config.local.json`：

```json
{
  "notion": {
    "token": "你的 internal integration token",
    "parentPageId": "目标父页面 ID",
    "apiVersion": "2026-03-11"
  }
}
```

4. 在文章卡片上点击“转存 Notion”。

也可以用环境变量 `NOTION_TOKEN`、`NOTION_PARENT_PAGE_ID` 和 `NOTION_VERSION`，它们优先于本机配置。Token 不应提交到仓库。

Notion 转存会先创建目标页面，再上传本地图片，最后按每批不超过 100 个 block 写入。进度保存在文章归档的 `exports/notion.json`；创建页和每批正文都带唯一对账 marker。即使远端已经写入、网络响应却丢失，下一次也只对账，不会盲目重放成重复页面或重复正文。同一文章还有进程内队列和跨进程锁，避免连点两次互相踩状态。

如果某张图超过当前 Notion 工作区的上传限制、格式不支持或上传失败，该图会降级为普通原图链接并留下警告，其他正文继续转存。

## 导入印象笔记 / Evernote

在文章卡片点击“印象笔记 / ENEX”下载文件，然后在印象笔记或 Evernote 的桌面客户端选择导入 ENEX。

ENEX 中包含：

- 标题、原文地址、抓取时间和标签；
- 清理后的 ENML 正文；
- 每张本地图片的 Base64 资源；
- 用实际内嵌图片字节的 MD5 生成的 `<en-media>` 引用。

Evernote ENEX 只允许内嵌 GIF、JPEG 和 PNG。MultiCut 会在导出时把本地 WebP、AVIF、BMP 等格式转换为兼容图片；超过单条笔记正文上限时，会生成带“1/N”标题的多条连续笔记，内容不会被截断。

这条路径不依赖已弃用的 Evernote EDAM API，也不依赖印象笔记生产 API key 的审批状态。

## HTTP API

云端模式只有 `GET /api/health` 不需要 Token，其余 `/api/*` 请求都必须带：

```text
Authorization: Bearer <MULTICUT_API_TOKEN>
```

常用接口：

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| `GET` | `/api/health` | 健康检查 |
| `POST` | `/api/auth-check` | 检查 Token 是否正确 |
| `POST` | `/api/capture-url` | 根据微信公众号 URL 直抓并归档 |
| `POST` | `/api/import-html` | 导入浏览器已经渲染或保存的完整 HTML |
| `POST` | `/api/clips` | 浏览器扩展提交结构化正文 |
| `GET` | `/api/clips` | 列出归档 |
| `GET` | `/api/clips/:id/article` | 读取结构化文章 |
| `GET` | `/api/clips/:id/file/article.md` | 下载 Markdown |
| `GET` | `/api/clips/:id/file/article.html` | 查看离线 HTML |
| `POST` | `/api/clips/:id/source/mhtml` | 上传 MHTML 网页快照 |
| `GET` | `/api/clips/:id/file/source/page.mhtml` | 下载 MHTML 网页快照 |
| `POST` | `/api/clips/:id/retry-assets` | 只重试失败图片 |
| `POST` | `/api/clips/:id/export/notion` | 转存 Notion |
| `GET` | `/api/clips/:id/export/evernote` | 下载 ENEX |

直抓示例：

```bash
curl -fsS http://127.0.0.1:3210/api/capture-url \
  -X POST \
  -H "Authorization: Bearer $MULTICUT_API_TOKEN" \
  -H 'Content-Type: application/json' \
  --data '{"url":"https://mp.weixin.qq.com/s/ARTICLE_ID"}'
```

成功响应会包含归档 ID、标题、抓取方式、`imageCount`、`imageTotal`、`warningCount` 和下载路径。不要只根据 HTTP 200/201 判断全文完整；还应核对标题、正文首尾、图片数量和警告。

`POST /api/import-html` 的 JSON 请求体是 `{ "sourceUrl": "...", "html": "..." }`。普通 JSON/HTML 请求上限为 15 MB，MHTML 上限为 100 MB。错误响应统一为：

```json
{
  "error": {
    "code": "browser_capture_required",
    "message": "错误说明",
    "details": {}
  }
}
```

下载 ENEX：

```bash
curl -fS http://127.0.0.1:3210/api/clips/CLIP_ID/export/evernote \
  -H "Authorization: Bearer $MULTICUT_API_TOKEN" \
  -o article.enex
```

## 配置参考

环境变量优先于 `config.local.json`：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `MULTICUT_MODE` | `local` | `local` 或 `cloud` |
| `MULTICUT_HOST` | `127.0.0.1` | 监听地址；本机模式只允许回环地址 |
| `MULTICUT_PORT` | `3210` | 服务端口 |
| `MULTICUT_DATA_DIR` | `./data` | 归档目录；容器内为 `/data` |
| `MULTICUT_API_TOKEN` | 本机模式自动生成 | 云端模式必须从环境注入至少 32 字节 |
| `MULTICUT_ALLOWED_HOSTS` | 空 | 云端模式必填，逗号分隔，不带协议和端口 |
| `MULTICUT_ALLOWED_ORIGINS` | 空 | 可选的精确 CORS Origin 白名单，不支持 `*` |
| `NOTION_TOKEN` | 空 | 可选的 Notion internal integration token |
| `NOTION_PARENT_PAGE_ID` | 空 | 可选的 Notion 目标父页面 ID |
| `NOTION_VERSION` | `2026-03-11` | Notion API 版本 |

本机模式会把随机配对 Token 写入权限为 `0600` 的 `config.local.json`。云端模式不会把 API Token 写入文件，并禁止通过网页接口修改 Notion 凭证。

## 备份、升级与迁移

- **Node.js 运行**：备份 `MULTICUT_DATA_DIR` 指向的整个目录。
- **Docker Compose**：先用 `docker volume ls` 确认实际卷名并备份对应卷；不要执行 `docker compose down -v`，除非确认已有备份且确实要删除归档。
- **迁移服务器**：停止写入后复制整个数据目录或卷，再使用相同版本启动；服务会根据磁盘中的 `article.json` 重建索引。
- **升级代码**：先备份数据，再拉取代码、运行 `npm ci` 和 `npm test`，最后重启服务。
- **轮换 Token**：生成新 Token，同时更新 MultiCut 和 OpenClaw 的 `MULTICUT_API_TOKEN`，然后重启两边。

源码升级示例：

```bash
git pull --ff-only
npm ci
npm test
```

Docker Compose 升级示例：

```bash
git pull --ff-only
docker compose up -d --build
docker compose ps
```

常用运维命令：

```bash
docker compose logs -f multicut
docker compose restart multicut
docker compose down
```

`docker compose down` 会停止并删除容器，但默认保留逻辑卷；不要随意加 `-v`。

## 本地归档结构

```text
data/
  index.json
  clips/2026/07/<clip-id>/
    article.json
    article.html
    article.md
    manifest.json
    assets/
      001-<sha256>.png
      002-<sha256>.gif
    source/
      original-response.html   # URL 直抓或 HTML 导入时
      page.mhtml               # 浏览器扩展高保真模式
    exports/
      notion.json              # Notion 断点与结果
```

`manifest.json` 保存核心元数据和每个归档文件的 SHA-256。即使 Notion 或印象笔记暂时不可用，HTML、Markdown、JSON 和图片仍然已经落盘。

服务每次启动都会扫描 `clips/`：如果机器在“归档已写完、索引尚未更新”的瞬间中断，文章会自动回到首页列表。

## 验证

```bash
npm test
npm run check
npm run verify -- data
```

自动化测试覆盖验证码空壳、纯图片文章、懒加载图、CSS 背景图、横向轮播静态展开、脚本清理、图片补抓、并发去重、孤儿索引恢复、MHTML、DNS 重绑定防护、本机与云端鉴权边界、Notion 长文本/行内图片/限额/响应丢失对账/并发锁，以及 ENEX 图片转换、分卷和 XML 边界字符。

本实现还用公开微信文章做真实回归。最新验收文章《这个97年的天才，把腾讯推上了牌桌》连续两次直抓成功：10,192 个非空白正文字符、15 张正文图片全部保留；归档另含 1 张封面，共 16/16 张图片保存成功且无警告。ENEX 与内部 ENML 也通过 Evernote 官方 DTD 的严格校验。

## 常见问题

| 现象 | 原因与处理 |
| --- | --- |
| 启动提示 Token 不足 32 字节 | 使用 `openssl rand -hex 32` 重新生成，并通过环境变量注入 |
| API 返回 `authentication_required` | OpenClaw 与 MultiCut 的 Token 不一致，或请求缺少 `Authorization: Bearer ...` |
| API 返回 `invalid_host` | `MULTICUT_ALLOWED_HOSTS` 没有包含请求使用的主机名；同机调用应填 `127.0.0.1` |
| OpenClaw 连接 `127.0.0.1` 失败 | 如果 OpenClaw 在独立容器中，`127.0.0.1` 指向容器自身，应改用共享网络或 HTTPS 私有入口 |
| 返回 `browser_capture_required` | 微信返回了验证页、异常页或空壳；在浏览器完成正常访问后使用扩展或 `--html-file` |
| 正文已保存但部分图片失败 | 归档仍然存在；使用文章卡片或 `POST /api/clips/:id/retry-assets` 补抓图片 |
| `--notion` 失败 | 检查 `NOTION_TOKEN`、`NOTION_PARENT_PAGE_ID`，并确认父页面已分享给 integration |
| 端口 3210 已被占用 | 停止旧 MultiCut 实例，或同时修改服务端 `MULTICUT_PORT` 和 OpenClaw 的 `MULTICUT_URL` |
| Docker 重建后找不到文章 | 检查是否仍挂载原来的 `multicut-data` 卷；不要创建新的空卷替代旧卷 |

## 当前边界

- Notion 的真实工作区转存需要用户自己的 integration token；仓库测试使用完整的模拟 API 流程，不包含任何用户凭证。
- Codex/ChatGPT 已连接的 Notion 授权不能导出为 raw integration token，因此云端容器不能直接复用该连接。当前 OpenClaw 客户端的 `--notion` 只会调用 MultiCut 的 Notion 接口，必须向 MultiCut 注入单独的 `NOTION_TOKEN` 和 `NOTION_PARENT_PAGE_ID`；让 OpenClaw 改用自己的 Notion 工具属于需要另行配置的编排路径，不是当前脚本的自动回退。
- 云服务器 IP 更容易触发微信风控。`/api/capture-url` 是快速通道，稳定路径仍是由 OpenClaw/用户浏览器取得已渲染完整 DOM 后提交 `/api/import-html`。
- 动态视频、音频、小程序和 Canvas 无法可靠转换为普通 HTML；正文会保留可访问链接，高保真内容由 MHTML 负责。
- 单 HTML 文件导入可以恢复文字与仍可访问的绝对图片 URL，但不会自动读取浏览器另存时生成的配套资源目录；此时优先使用扩展与 MHTML。
- 微信页面结构仍可能变化。解析器集中在 `extension/content.js` 和 `src/article.js`，失败时原始 HTML / MHTML 仍可用于恢复和升级解析。
- 文章版权仍属于原作者。工具默认用于个人保存与迁移，不应把归档批量公开再分发。

## 设计原则

1. **本地归档是真源**：Notion、印象笔记、Evernote 都只是可重试的投影。
2. **用户浏览器是主捕获面**：复用用户已经合法访问并显示的页面，不依赖不稳定的服务端反爬对抗。
3. **成功必须可证明**：记录正文字符数、图片成功数/总数、捕获通道和警告，不生成“空笔记成功”。
4. **不执行捕获页脚本**：所有 HTML 都先清理；离线预览使用严格 CSP 和 sandbox。
5. **外部下载不碰内网**：URL、重定向和 DNS 结果逐次校验，实际连接固定到已验证公网 IP。
6. **凭证不进仓库**：本机模式只写权限为 `0600` 的忽略文件；云端模式只接受环境/秘密管理器注入，不把 Token 写入镜像或归档。

## 主要参考

- [Chrome Content Scripts](https://developer.chrome.com/docs/extensions/develop/concepts/content-scripts)
- [Notion File Uploads](https://developers.notion.com/guides/data-apis/working-with-files-and-media)
- [Notion Request Limits](https://developers.notion.com/reference/request-limits)
- [Evernote ENML](https://dev.evernote.com/legacy/doc/articles/enml)
- [Evernote Note Export Format](https://dev.evernote.com/legacy/doc/articles/note_export)
- [OpenClaw Skills](https://docs.openclaw.ai/tools/skills)

## License

MIT
