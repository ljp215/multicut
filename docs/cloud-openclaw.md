# 云端部署与 OpenClaw 接入

MultiCut 有两个运行边界：

- `local`：默认模式，服务只监听回环地址，本机控制台和浏览器扩展可用。
- `cloud`：面向 OpenClaw 的私有 API 模式。除健康检查外，所有 API 都强制 Bearer Token；控制台、配对码和在线修改 Notion 凭证均关闭。

不要只把本地模式的监听地址改成 `0.0.0.0`。云端模式要求显式 Host 白名单和至少 32 字节的 API Token。

## 1. 准备环境变量

生成随机 Token，并通过服务器的秘密管理器注入。不要把值写入仓库或聊天记录。

```text
MULTICUT_API_TOKEN=<至少 32 字节的随机值>
MULTICUT_ALLOWED_HOSTS=clip.example.com
NOTION_TOKEN=<可选，Notion internal integration token>
NOTION_PARENT_PAGE_ID=<可选，已共享给 integration 的父页面 ID>
```

Codex/ChatGPT 中已连接的 Notion 授权不能导出为 raw token，也不能被云端容器直接复用。云端自动转存需要单独的 Notion internal integration；如果只由 OpenClaw 调用其自身的 Notion 工具，则可以不向 MultiCut 注入 Notion 凭证。

## 2. 启动单实例服务

```bash
docker compose up -d --build
```

Compose 默认只把端口发布到云主机的 `127.0.0.1:3210`。在它前面配置 HTTPS 反向代理、私有隧道或 Tailnet，并保留原始 `Host`；不要把 3210 端口直接暴露到公网。

当前归档索引和写锁是单进程设计：只运行一个副本，并把 `/data` 挂载到持久卷。扩容前需要把索引、对象和锁迁移到共享数据库/对象存储。

健康检查：

```bash
curl -fsS -H 'Host: clip.example.com' http://127.0.0.1:3210/api/health
```

## 3. 验证受保护 API

以下示例中的 Token 从环境读取，不应直接写在命令中：

```bash
curl -fsS https://clip.example.com/api/auth-check \
  -X POST \
  -H "Authorization: Bearer $MULTICUT_API_TOKEN"
```

提交文章：

```bash
curl -fsS https://clip.example.com/api/capture-url \
  -X POST \
  -H "Authorization: Bearer $MULTICUT_API_TOKEN" \
  -H 'Content-Type: application/json' \
  --data '{"url":"https://mp.weixin.qq.com/s/ARTICLE_ID"}'
```

云服务器 IP 可能被微信风控。直抓失败时，使用用户已正常打开的浏览器完成懒加载，再把渲染后的完整 HTML 提交到 `/api/import-html`。MultiCut 不上传 Cookie，也不绕过验证码。

## 4. 安装 OpenClaw skill

OpenClaw 官方支持从本地目录安装包含 `SKILL.md` 的技能：

```bash
openclaw skills install ./openclaw/multicut --as multicut
```

把以下变量通过 OpenClaw 的秘密管理或宿主进程环境注入，不要存进 skill：

```text
MULTICUT_URL=https://clip.example.com
MULTICUT_API_TOKEN=<与服务端相同的 Token>
```

新会话中可以直接说“把这个微信公众号文章剪藏到 Notion”，或显式使用 `/multicut`。Skill 会调用 `openclaw/multicut/scripts/multicut.mjs`，输出不包含 Token 的验收数据。

## 5. 成功判定

一次剪藏至少要核对：

- 标题和公众号不是验证码/异常页；
- 正文字符数不是空壳，并且首尾段存在；
- `imageCount === imageTotal`；
- `warningCount === 0`；
- 归档 ID 在重试时保持一致；
- 请求 Notion 转存时，返回页面 ID 或 URL，并能重新读取页面首尾内容。

HTTP 201 只代表请求已创建资源，不能单独证明全文未截断。
