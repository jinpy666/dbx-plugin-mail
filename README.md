# 邮箱（Mail · io.dbx.mail）

本地优先的多账户邮件工作台，作为 **DBX 插件**运行。

> **许可与来源**：本项目以 **AGPL-3.0-only** 发布；邮件引擎 `flectar-mail-core`
> 与 `jmap-client` vendored 自 [flectar/mail](https://github.com/flectar/mail)
> （AGPL-3.0；jmap-client 为 Apache-2.0 OR MIT 双许可，按 Apache-2.0 使用），
> 固定 commit 与补丁见 [`vendor/flectar/UPSTREAM.md`](vendor/flectar/UPSTREAM.md)。
> 本项目与 Flectar 无隶属或背书关系；详见 [NOTICE](NOTICE) 与
> [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。
邮件副本、正文、附件与草稿都缓存在本机 SQLite 与数据目录里，**离线也能读、能写、能排队发送**；
所有文件系统操作（附件落盘、`.eml` 导入导出、目录浏览、原始邮件缓存）都由 Rust Sidecar 完成，
插件页面本身没有文件系统与网络权限。

![邮箱总览](docs/media/01-inbox-overview.png)

**更多截图与功能说明**见[产品宣传页](docs/MEDIA.zh-CN.md)。

界面与信息架构对齐开源邮件客户端 [flectar/mail](https://github.com/flectar/mail)：
语义色板、字体层级、布局度量（侧栏 230 / 列表 390 / 工具栏 64）、顶栏标签、
列表行与阅读器卡片都按其 `ui/design-system.slint` 的契约实现；邮件引擎直接使用
其 `flectar-mail-core`，UI 代码为按 DBX 插件体系独立编写的 React 实现。

## 0. 安装

从 [Releases](https://github.com/jinpy666/dbx-plugin-mail/releases) 下载对应平台的
`io.dbx.mail-<版本>-<平台>.dbxp`（`windows-x64` / `linux-x64` / `linux-arm64` / `darwin-x64` / `darwin-arm64`，
由 CI 在各自原生 runner 上构建），或在 DBX 的插件商店里搜索「邮件 / DBX Mail」。
最新版本与更新说明见 Releases 页（五平台未签名包）。

![三栏工作台](screenshots/01-inbox.png)

## 1. 功能

| 模块 | 能力 |
| --- | --- |
| 账户 | IMAP/SMTP 多账户；8 种服务商预设（Gmail / Outlook / QQ / 腾讯企业邮 / 163 / 阿里云 / iCloud / Yahoo）按域名自动填服务器；**autoconfig 自动发现**（Thunderbird ISPDB 双源）；向导五类型：IMAP / **JMAP** / Graph / **POP3** / **本地邮件**（一键建号）；**侧栏 Profile 切换过滤列表**；手动改 host/port/加密方式；添加前测试连接；文件夹发现；**Microsoft 365 / Outlook.com 走 OAuth 登录 Outlook IMAP/SMTP**（见下节）；**DBX 连接管理器可直接建 IMAP/SMTP 账户**（见 §1.3）；**Profile 管理（名称/颜色/账户集合）与账户颜色徽标**；账户级同步设置（历史范围 / 预下载 / 检查间隔 / 服务器推送 / 已发送副本 / 新邮件格式 / 纯文本回复 / 回复位置 / 已读回执） |
| AI 工具 | MCP 工具面 20 工具（检索 / 读写 / 日历 / 联系人 / 规则 / 文件夹），设置 → Agent **逐工具启用与审批门卫**（禁用拒绝 -32602、未审批 -32000、活动可撤销），进入内置 AI 与外部 dbx MCP 服务（见 §1.2） |
| 密码 | 系统凭据库（Windows Credential Manager / macOS Keychain / Secret Service）；不可用时退化为 AES-256-GCM 本地加密文件（`secrets.key` + `secrets.bin`，Unix 0600） |
| 同步 | 由 `flectar-mail-core` 统一调度：IMAP `UIDVALIDITY`/增量拉取、旗标双向、IDLE/轮询、POP3/JMAP 能力随引擎提供；IMAP/JMAP 支持按文件夹开关后台同步（收件箱/已发送/草稿始终同步）；`sync/status` 与进度事件实时反映当前文件夹；可手动同步、可关自动检查 |
| 会话列表 | 按 `References`/`In-Reply-To`/`Message-ID` 归并会话，会话内计数与未读聚合；过滤（全部 / 未读 / 星标 / 附件）；跨账户「所有收件箱」；标签/分类分组与按标签筛选；按本地日期分组（今天/昨天/更早，可在设置关闭）；搜索主题、摘要、发件人、收件人与正文全文；分页加载 |
| 保存的搜索 | 搜索框查过后一键存为命名搜索；侧栏分组、点击即查、右键重命名/删除；保存在 core 全局设置里 |
| AI | 阅读 AI 摘要（要点/时间线/下一步）、撰写 AI 菜单（起草/改写六预设/快速回复/回答）、邮件翻译（DeepL/LibreTranslate + 本地语言检测提示）。AI 生成统一走 **DBX 内置 AI**（`host.ai`，宿主按次确认），插件不再保存模型地址/密钥；设置 → AI 只保留 DBX 模型选择与隐私开关（默认关，关闭即拒绝一切外发）。旧版直连 AI 与“翻译复用 AI 模型”已移除 |
| 文件 | 顶层文件视图：JMAP/WebDAV 存储目录浏览与分页、邮件附件搜索（FTS）、下载/上传、离线 pin、图片/PDF/文本预览、Nextcloud 链接服务分享；能力探测——账户不支持时入口空态说明 |
| Agent/MCP | MCP 工具 6→16：新增 mail_search/mail_thread/calendar_*/contacts_search 只读组与 mail_draft/mail_snooze/rules_create/calendar_event_create/contact_save 写组（默认 dryRun 两阶段、execute 需开写权限）；设置 → Agent 访问三开关（可读/可写/仅草稿）+ 活动日志（含拒绝记录）与一键撤销/清空 |
| 通知与撤销 | 应用内通知中心（新邮件聚合、>3 条合并摘要、单条/全部已读、点击跳转）；通用撤销条（归档/删除/移动/标签后 10s 可撤销，core 30s 窗口）；已读回执应答卡（发送/不发送，一次性）；发送前检查（空主题确认、疑似忘附件提醒） |
| 账户深度 | 文件夹角色映射 UI（sent/drafts/trash/spam/archive）；服务器超时与代理（30/60/120/300s 白名单 + 网络探测）；自动回复（服务端直存或 Sieve，起止时间/仅联系人/仅域）；废纸篓与垃圾邮件保留天数清理；存储统计（总量+每账户）、数据库快照、账户邮件导出（mbox） |
| 导入 | 从 Thunderbird / Apple Mail / Outlook(.olm) / 通用 mbox / 备份文件导入：两阶段（预览文件夹与计数 → 确认导入），可入本地邮件账户或现有账户 |
| OpenPGP | GnuPG 桥（inline PGP）：撰写器签名/加密（密钥选择、收件人公钥匹配、口令仅内存）、阅读器解密条（原文/解密双向切换）；`pgp/status|keys|sign|encrypt|decrypt`；未安装 GnuPG 时能力探测降级 |
| 身份与签名 | 撰写器 From 菜单列出账户+全部发送身份（≤1000，搜索选择）；切换身份带出该身份的自动 Cc/Bcc（保留已输入地址）与默认签名；逐封 From（`compose/send.fromEmail`）；设置→账户内身份 CRUD、命名签名（富文本、新邮件/回复默认）、模板/快速回复（插入即计数） |
| 日历 | CalDAV / Google / Microsoft 日历连接（浏览器授权轮询）；月/周/日/议程四视图；事件 CRUD（标题/全天/时区显示/地点/描述/参与者/Teams 会议链接；重复规则只读回显）；邮件内邀请卡：接受/可能/拒绝三态、加入日历、加入会议、冲突提示、更新/取消状态、邀请策略（所有人/认识的人/仅答复时） |
| 联系人 | CardDAV 与 Google Contacts 同步（两段式授权）；字母分组列表 + 搜索 + 详情卡（头像/邮箱/电话/组织/备注）编辑删除；撰写器收件人自动补全（前缀 + 互动频率两种来源）；vCard 2.1/3.0/4.0 两阶段导入（合并/新增/复制三策略 + 冲突合并）与导出 |
| 稍后处理 | 会话稍后处理（今天晚些/明天/下周早/周末/自定义，UTC 毫秒存储、本地时区展示）、到期回顶；回复提醒（阅读器入口、侧栏解除）；定时发送独立视图（改期/立即发送/取消回草稿）；侧栏三徽标 |
| 搜索 | 上游语法全集：短语、`OR`、括号、负号、`from:/to:/subject:/body:/filename:/in:*（含 anywhere）/after:/before:/newer_than:/older_than:/larger:/smaller:`；服务器续搜（每账户 25 条/页）；保存搜索计数与右键排序；排序（最新/最早）按范围记忆 |
| 收件规则 | 设置 → 规则：条件（发件人/收件人/主题/邮件列表/大小/自定义头/正文/附件 × 包含/等于/正则/存在/大小比较 × 取反）与动作（移动/标签/已读/星标/归档/垃圾/分类）；全部/任一条件、命中后停止；上移下移排序、启停、预览命中数、立即运行；新邮件到达时由 core 按顺序执行；服务器规则/Sieve：每账户状态（可用/不可用/他人脚本/需前置/被修改/失败）与上传（run-before 确认），规则「仅在应用内」问题标记，从邮件/会话一键建规则 |
| 标签 | 侧栏「标签 / 分类」分组；会话打标签、标签 chips（列表 + 阅读器）、按标签过滤；新建/重命名/删除标签（自动分类不可删）；Gmail 标签支持「在标签列表中显示 / 仅有未读时显示 / 隐藏」并回写 Gmail；标签经由 core `perform_action` 离线入队 |
| 文件夹 | 侧栏新建文件夹、右键重命名/删除；设置 → 账户内管理每个文件夹的可见性与同步（隐藏后邮件仍同步、只是不在侧栏；IMAP 可暂停同步）；系统文件夹由 core 拒绝危险操作 |
| 阅读器 | 会话内查找（高亮+计数+上下导航）、缩放 50–200%（持久化）、打印（纯 CSS）、消息源码（RFC822 原文，2MB 截断）；附件预览（图片 lightbox / PDF 内嵌 / 文本展开，字节全部来自本地缓存）； 会话内多封邮件折叠展开；退订（RFC 8058/邮件/网页三态）与拉黑发件人；正文由 `mail-parser` 解析后本地渲染；HTML 先经 DOMPurify 白名单清洗；**远程图片默认不加载**——挂载前就把 `src` 换成占位，不会自动向图床发起任何请求；用户点「显示图片」后由本地后端代理取回并转 data URL（SSRF 白名单 + 逐跳重定向复核，拒绝环回、内网与 CGNAT） |
| 附件 | 解析 `mail-parser` 的部件索引，按需从原始邮件取字节；保存时自绘目录选择器选目录、同名自动加序号不覆盖；25 MB 单文件上限（`mail/part` 30 MB） |
| 撰写 | 富文本（加粗 / 斜体 / 下划线 / 删除线 / 等宽 / 链接 / 引用 / 列表 / 清格式）；多收件人、抄送、密送；多账户切换发件人；签名自动插入；附件拖入或选择；`Ctrl/⌘ + Enter` 发送 |
| 草稿 | 每 4.5 秒自动存草稿；关闭时可选「存为草稿 / 放弃」；草稿箱可继续编辑，发送后自动删除 |
| 发件箱 | 立即发送也先入队（留 `undoDelay` 撤销窗口）；定时发送（10 分钟 / 1 小时 / 明早 9:00 / 自定义时间戳）；后台每 2 秒投递，失败累计次数并可重试；崩溃重启后把 `sending` 复位为 `queued` |
| 归档与删除 | 存档 / 垃圾 / 已删除 / 移动到指定文件夹；IMAP 侧优先 `MOVE`，不支持时退化为 `COPY + \Deleted + EXPUNGE` |
| 导入导出 | `.eml` 导出到选定目录（按主题截断命名、同名加序号）；`.eml` 导入到当前文件夹（本地建档、写正文与附件缓存） |
| 界面 | 顶栏 Profile + 会话标签、三栏（侧栏 / 会话列表 / 阅读器）、侧栏文件夹搜索、按会话聚合、深浅色（跟随系统 / 手动）、列表密度、七语、简洁模式（全宽列表）、右下浮动撰写器、阅读器垃圾/移动操作、`j/k` `c` `r` `a` `f` `e` `#` `s` `u` `/` 快捷键；**收件箱分栏条（全部/重点/其他 + 移栏）、全选与标记全部已读、重要度徽标与筛选**；**外观：主题预设/自定义色板/界面字号/消息颜色规则**；**阅读器：多封保持打开、逐条导航、显示选项（远程图片/深色 HTML 适配/字号/纯文本）** |
| 演示模式 | 地址后加 `?demo=1` 且无 Sidecar 时使用内存数据，用于没有邮箱时预览界面 |

![阅读器](screenshots/02-reader.png)

## 1.1 Microsoft 365 / Outlook.com（Graph API）

微软已对 Microsoft 365 与 Outlook.com 停用 IMAP/SMTP 基本认证，纯密码登录不可用。
新引擎（`flectar-mail-core`）用 **OAuth2 令牌登录 Outlook 的 IMAP/SMTP**，与密码
账户共用同一套同步、会话、附件、草稿与发件箱实现。

- **浏览器授权**：授权码 + PKCE（公共客户端，无 secret）。core 在
  `127.0.0.1` 回环端口接收回调，refresh token 存入系统凭据库/AES 加密文件，
  access token 只驻内存并到期刷新。授权成功后账户即建立，无需再建号。
- **纯后台 `client_credentials`**：无浏览器交互，用 Azure 应用的 Client ID /
  Tenant ID / Client Secret 直接读写指定邮箱（需管理员同意的应用程序权限
  `Mail.ReadWrite` / `Mail.Send`）。可在向导里添加，也可在 DBX 连接管理器里建
  `kind=graph`、`auth_mode=app` 的连接——后者的 secret 只留内存，不落盘。纯后台账户
  直接走 Graph REST API（`/users/{目标邮箱}`）收发；文件夹管理、服务端搜索
  （`$search`）与草稿回写都走同一套客户端；浏览器授权的账户不能在
  DBX 连接管理器里直接连接，需在插件工作台里完成 Microsoft 登录。

- **自备 Azure 应用**（向导里填 Client ID；也可用环境变量
  `FLECTAR_MAIL_MS_CLIENT_ID` 在构建/启动时注入）：

  1. 登录 [portal.azure.com](https://portal.azure.com) → Microsoft Entra ID → 应用注册 → 新注册；
  2. 受支持账户类型选「任何组织目录中的账户和个人 Microsoft 账户」；
  3. 重定向 URI：平台选「移动和桌面应用程序」，填 `http://localhost`（不带端口，
     系统会用随机回环端口）；
  4. API 权限 → 添加权限 → **Outlook**（不是 Microsoft Graph）→ 委托权限：
     `IMAP.AccessAsUser.All`、`SMTP.Send`；再补 `offline_access`、`openid`、
     `profile`、`email`。受限租户可能需要管理员同意；
  5. 把「应用程序(客户端) ID」填入插件向导（租户固定 `common`），点「授权并添加」。

- **同步与发送**：由 core 统一处理——文件夹角色映射、增量同步、MIME 解析、
  发送后落「已发送」，邮件头 `Message-ID` / `References` 保留。
- **重新授权**：设置页的「重新授权」会重走同一流程并在原账户上换新令牌，
  不会新建账户。

## 1.2 AI 工具（MCP）

插件通过 `mcp` 贡献点把邮件能力暴露给 DBX 内置 AI 与外部 `dbx` MCP 服务
（`external_tools: true`，工具分 `mailbox-read` / `mailbox-write` 两个工具集）。
`mcp/tools` 只做发现（无副作用），`mcp/call` 逐参数校验后复用 Sidecar 内部引擎：

| 工具 | 读写 | 说明 |
| --- | --- | --- |
| `folder_list` | read | 列出某账户全部文件夹与计数 |
| `mail_list` | read | 按文件夹/关键词列会话，`cursor`（`o<offset>`）+ `limit`（1-50）分页 |
| `mail_read` | read | 按消息或会话 id 返回纯文本正文（正文缺省时自动 HTML 转文本；按需取正文可走网络） |
| `mail_flag` | write | 设置/清除 已读、星标、已答复 |
| `mail_move` | write | 按角色名或文件夹 id 移动邮件（默认归档） |
| `mail_send` | write | 发送邮件；**两阶段**：先 `dryRun: true` 预览收件人/主题/正文（不入队），再去掉 dryRun 真正入发件箱 |

- 工具以插件自有账户为作用域；宿主注入的 `connectionId` 只接受、不透传。
- 凭据红线：参数与输出都不含密码/令牌；工具定义经断言校验不出现敏感词。
- `mail_send` 不支持附件；发送经发件箱队列投递并保留撤销窗口。

## 1.3 DBX 连接管理（connection-provider）

在 **DBX 宿主连接管理器**里也能创建、测试、连接、断开邮件账户
（`connection-provider` 贡献点，表单字段与插件内 `account/add` 参数对齐）：

- **账户类型 `kind`**：`imap`（IMAP/SMTP 服务器，含 host/port/加密/用户名/密码）、
  `pop3`、`jmap`、`graph`。`graph` 只接纯后台（`auth_mode=app`，Azure 应用的
  client credentials）；浏览器授权在插件向导里完成，宿主生命周期遇到
  `auth_mode=browser` 会返回 `-32004` 并提示改授权方式。
- **生命周期**：`connection/test` 做 IMAP/SMTP 探测（与引擎无关）；`connection/connect`
  以邮箱幂等建号（同邮箱复用 core 账户，只刷新凭据）。**connect 不等网络**：宿主必须等
  connect 返回才建工作台 tab，因此已有账户的重连只把凭据/注册放进内存覆盖层就返回，
  凭据校验、文件夹发现与首拉都在后台跑（失败以账户状态 `syncError` 在 tab 里呈现）；
  只有首次建号或改了读取的邮箱才在 connect 里联网探测（首次建号仍等文件夹落地后返回）。
  `connection/disconnect` 解除绑定并把账户切到「仅手动检查」，账户与本地缓存保留。
- **绑定表**：`connectionId → core accountId` 存在
  `<plugin-data>/engine/host-links.json`（不含凭据），`account/byConnection` 与
  `app/bootstrap` 的宿主作用域都读它。
- **凭据语义**：宿主连接的密码只进 core `CredentialStore` 的**内存覆盖层**，
  来源是 DBX 连接存储；`connection/connect` 时注入、`disconnect` 时丢弃，
  插件不落盘（新建宿主账户时还会删掉 `add` 阶段写下的持久化副本）。向导建的
  账户仍走系统凭据库/AES 文件，两者互不覆盖。
- 与插件内向导并存：同一邮箱共享一个 core 账户，`hostBound`/`hostConnectionId`
  标记来源；`connection/disconnect` 只解绑、不删除账户或缓存。

## 1.4 DBX 集成

插件按宿主能力逐项接入，全部 optional 降级（浏览器直连时静默跳过）：

- **UI 状态持久化**：工作台 iframe 是 opaque origin，直接 `localStorage` 会抛
  SecurityError；界面状态（工作区模式 / Profile）经 `shared/frontend/pluginStorage`
  走 `host.storage`（Host API 1.2），无宿主时回退 localStorage/内存。
- **标签页标题**：`host.setTitle` 跟随当前范围/打开的会话更新（如「所有收件箱 (11)」）。
- **事件**：`host.events` 接收 `mail/new`、`mail/updated`、`sync/status` 等推送。
- **外部链接**：邮件正文的 `http(s)` 链接不会导航插件自身；先试 `host.openUrl`
  （按 `host.openUrl:<origin>` 白名单），再试弹窗，最后复制到剪贴板并提示。
- **其余**：MCP 工具面（§1.2）、连接管理（§1.3）、宿主文件选择器、系统凭据库。

## 2. 架构

```
┌──────────────── DBX 宿主（workbench iframe，CSP: connect-src 'none'）────────────────┐
│  React 19 + Zustand + Tailwind v4（单文件 bundle → ui/）                             │
│  window.dbxPlugin.invoke(method, params)  ── JSON-RPC 2.0 over stdin/stdout ──┐     │
└───────────────────────────────────────────────────────────────────────────────┼─────┘
                                                                                │
┌──────────────────────── Sidecar：backend（Rust / tokio）──────────────────────▼─────┐
│ main.rs     逐行读 JSON-RPC，握手 plugin/initialize，分发 40 余个方法               │
│ accounts.rs 服务商预设、账户增删改查、连接测试、文件夹发现                          │
│ hostconn.rs DBX 宿主连接生命周期：test/connect/disconnect、内存会话表、Graph 壳     │
│ mcp.rs      MCP 工具面：mcp/tools 纯发现 + mcp/call（列表/阅读/旗标/移动/发送）     │
│ imap.rs     async-imap + rustls（SSL/TLS 与 STARTTLS），UTF-7 文件夹名编解码         │
│ oauth.rs    OAuth2 授权码 + PKCE、127.0.0.1 回环回调、token 刷新与轮换回存           │
│ graph.rs    Microsoft Graph REST：folders/delta/$value/flags/move/MIME 发送          │
│ smtp.rs     lettre（SSL/TLS / STARTTLS / 明文），mail-builder 组装 MIME             │
│ mime.rs     mail-parser 解析、cid: 内联图转 data URL、附件与正文抽取、会话 key       │
│ sync.rs     增量同步、旗标双向、按需取正文、移动/删除、SMTP 投递 + APPEND 已发送     │
│ compose.rs  发件箱队列、撤销窗口、定时投递、草稿读写                                │
│ files.rs    目录浏览、附件保存、上传暂存、.eml 读写、同名去重                        │
│ net_guard.rs 出网白名单：图片代理的主机校验与逐跳重定向复核                          │
│ db.rs       SQLite（WAL）：11 张表、会话聚合查询、全文过滤                          │
│ secrets.rs  keyring → AES-GCM 本地加密兜底                                          │
│ tls.rs / stream.rs  进程级 rustls ClientConfig、Plain/TLS 流抽象                    │
└────────────────────────────────────────────────────────────────────────────────────┘
```

- 协议：DBX Plugin Protocol **v1**，`plugin/initialize` 返回 `protocolVersion: 1`，
  `plugin.id` / `plugin.version` 必须与 `manifest.json` 完全一致（否则宿主报
  `Sidecar identity or protocol does not match manifest`）。
- 清单 `permissions` 只声明 `host.events`（订阅宿主事件）；宿主只接受
  `host.network:<url>` 形式的网络权限，写 `host.copy` 之类会被判为
  `Unsupported plugin Host API permission` 而拒绝加载。剪贴板/文件/网络都由
  Sidecar 或页面自身完成。
- 前端不直接联网：远程图片、IMAP、SMTP 全部经由 Sidecar。

## 3. 数据与隐私

| 内容 | 位置 |
| --- | --- |
| 账户（不含密码）、文件夹、邮件头、旗标、设置 | `<数据目录>/engine/flectar-mail.db`（core，SQLite/WAL） |
| 正文与附件缓存 | core 的 data/cache（`<数据目录>/engine/` 下），按需下载 |
| 密码 / OAuth token（向导账户） | 系统凭据库；不可用时 `<数据目录>/secrets.bin`（AES-256-GCM，密钥 `secrets.key`） |
| 密码（DBX 连接账户） | 不落盘：连接时从 DBX 连接存储注入内存，断开即丢弃 |
| 宿主连接绑定 | `<数据目录>/engine/host-links.json`（只有 connectionId → accountId） |
| 界面偏好 | `<数据目录>/engine/prefs.json`（列表每页条数等非敏感展示偏好） |
| 上传暂存 | `<数据目录>/tmp/`（撰写器附件先落这里，路径记入草稿） |
| 旧库（仅回退） | `<数据目录>/dbx-mail.db`：`MAIL_ENGINE=legacy` 时使用 |

数据目录由宿主通过环境变量提供（`DBX_PLUGIN_DATA_DIR`），插件不写插件目录之外的位置。

## 4. 构建

前置：Node 20+、Rust stable、`cargo` 走镜像（`backend/.cargo/config.toml` 已配 rsproxy）。
Windows 本机若没有 MSVC Build Tools、或 MSVC 的 `link.exe` 被 Git 自带的 `link` 抢占，
在该机器上执行 `rustup default stable-x86_64-pc-windows-gnu` 切 gnu 工具链（机器级设置，
仓库不携带工具链文件——`rust-toolchain.toml` 对全平台生效，钉 windows-gnu 会让 macOS/Linux 上
cwd 位于 `backend/` 的 cargo 直接报非法工具链）。

```bash
npm install
npm run build          # vite → ui/（单文件 bundle，不可拆包）
npm run backend        # cargo build --release → backend/target/release/backend[.exe]
npm run engine-check   # 默认引擎冒烟（启动 / 能力表 / 设置 / OAuth URL 与取消 / 不支持项）
npm run graph-app-check # 默认引擎 + mock Graph：纯后台收发 / 宿主连接 / 迁移 / secret 不落盘（需 debug 构建）
npm run sidecar-check  # 旧实现 + mock Graph 冒烟（显式 MAIL_ENGINE=legacy，需 debug 构建）
npm run pack           # scripts/package.mjs → release/<id>-<version>-<当前平台>.dbxp（本地只能打当前平台）
```

**多平台包由 CI 产出**：`.github/workflows/plugin-release.yml` 调用
`t8y2/dbx` 的复用工作流，在 `ubuntu-24.04` / `ubuntu-24.04-arm` / `windows-2022` /
`macos-15-intel` / `macos-15` 上各构建一次，产物挂到对应 Release。
发版流程：改版本号 → 打 tag → **Publish release**（draft 不触发 `release: published`）→
等 5 个 job 绿 → 下载 `release-candidates.json` 生成商店候选。
带原生 Sidecar 的插件无法产出 universal 包，官方 CLI 会直接拒绝跨平台打包。

- 多平台包由 CI 按 runner 原生 stable 工具链构建（Windows 为 MSVC），仓库不固定工具链。
- `npm run pack` 用本地打包器复刻官方 CLI 的产物格式（同样的目录布局、`checksums.json`、
  `artifact.json` 与改写后的 `manifest.json`）。之所以不用 `npm run pack:cli`：官方 CLI 以 `\\?\`
  前缀路径调用 cargo，MinGW 的 ld 无法处理，且没有跳过编译的开关。
- 若在装有 MSVC Build Tools 的机器上，`npm run pack:cli` 可直接使用。

本地预览界面（无宿主、无后端）：`npm run dev` 后访问 `http://localhost:5173/?demo=1`。

## 5. 目录结构

```
dbx-mail/
├─ manifest.json            # 插件清单（id / 版本 / 权限 / workbench 贡献）
├─ dbx-plugin.toml          # 打包配置（Rust backend + include 列表）
├─ backend/                 # Rust Sidecar（协议壳；引擎接入见 src/engine/）
├─ vendor/flectar/          # vendored 邮件引擎（AGPL-3.0，固定 commit，见 UPSTREAM.md）
├─ tools/migrate/           # 旧库 → 新引擎的只读迁移报告工具（P1 骨架）
├─ src/                     # 前端
│  ├─ lib/{bridge,rpc,demo,i18n,format,html}.ts
│  ├─ stores/{mail,composer,ui}.ts
│  └─ components/{Sidebar,ThreadList,Reader,Composer,SettingsDialog,AccountWizard,DirPicker,ShortcutsDialog}.tsx
├─ ui/                      # 构建产物（被宿主注入）
├─ scripts/sidecar-check.mjs
├─ screenshots/             # 文档截图
├─ docs/                    # 版本与部署说明
└─ licenses/                # 第三方许可证副本
```

## 6. 已知限制

- 向导只创建 IMAP/SMTP 与 Microsoft OAuth 账户；POP3/JMAP 能力由 core 提供但暂无 UI。Microsoft 365 / Outlook.com 走 Graph：浏览器授权（见 §1.1）或纯后台 `client_credentials`（向导 / 宿主连接）；机密客户端授权码（浏览器授权 + secret）不提供。
- 纯后台 Graph 账户（`client_credentials`）：文件夹可新建（含子文件夹）/重命名/删除（系统文件夹只读）、草稿回写到邮箱「草稿」文件夹、支持服务端搜索（Graph `$search`）；仍没有服务端规则 / 自动回复 / 日历与联系人；邮件逐封下载原文（Exchange 限每邮箱 4 并发，约每秒几封），所以默认只同步最近 **1 个月**，可在账户设置里调大。
- 富文本编辑器使用 `document.execCommand`，是本机 Chromium 的行为，功能足够但已废弃；后续可换可编辑层。
- 会话聚合依赖邮件头的 `References` / `In-Reply-To`，主题相同但无引用头的邮件不会合并。
- 搜索为 SQLite `LIKE`（不是 FTS5）：几千封邮件的本地缓存下足够快，超过十万封需要换 FTS。
- 附件不落库，只在需要时从原始邮件重新解出；若原始 `.eml` 被手工删除，附件将无法再取。
- 日历（`.ics`）只作为附件展示，不解析为日程。

## 6.1 服务商兼容性处理

中文文件夹名（如「已发送」「草稿箱」「垃圾邮件」）在 IMAP 线上协议里必须转成 **modified UTF-7**（[RFC 3501 §5.1.3](https://www.rfc-editor.org/rfc/rfc3501#section-5.1.3)），服务器只认 `&XfJT0ZAB-` 这种形式。本插件的处理规则：

- 数据库与界面里统一存**解码后的可读名字**；只在向服务器发 `SELECT` / `EXAMINE` / `STATUS` / `COPY` / `MOVE` / `APPEND` 前编码（`imap::encode_utf7`）。
- 若编码版被服务器拒绝，自动退回**原始名字**再试一次，兼容返回原始 UTF-8 名字的少数服务器。
- 能力列表含 `ID` 时先发 [RFC 2971](https://www.rfc-editor.org/rfc/rfc2971) 报到（`name` / `version` / `vendor`）。163、126 等国内邮箱不做这一步会以 `Unsafe Login` 拒绝 `SELECT`，表现为「连接测试通过但同步报错」。

## 6.2 正文渲染

邮件 HTML 先过 DOMPurify 白名单，再进入渲染策略（`src/lib/html.ts`）：

| 内容 | 处理 |
| --- | --- |
| 远程图片 | 默认拦截：**挂载前**就把 `src` 换成 1×1 透明 GIF + 斜纹占位框（按原始 `width`/`height` 定尺寸），原地址存进 `data-remote`，点「显示图片」后经本地代理取回转 data URL；声明尺寸 ≤2px 的按跟踪像素直接隐藏 |
| CSS 背景图 | `background-image: url(http…)` 与 `background="…"` 同样先拦后取 |
| `cid:` 内嵌图 | 后端解析时已转成 data URL，不需要联网 |
| 邮件 `<style>` | 整段抽出 → 所有选择器加 `.mail-html` 前缀（`@media` 递归）→ 去 `@import` → `position:fixed` 落回文档流 → 以 `textContent` 注入，避免邮件样式改到应用自身 |
| 排版语义 | Tailwind preflight 会清零 `*` 的 margin、去掉列表符号、把 `h1~h6` 拉平、把 `img` 变块级；`.mail-html` 内已逐项还原 |
| 深色模式 | 摘掉写死的 `color` / `background` / `border-color`（内联与 `<style>` 都摘），交给主题变量 |

- 「显示图片」当前是**会话级**开关：点一次之后，本会话打开的其它邮件也会自动取图。
  按邮件/按发件人的粒度留待后续版本。

回归脚本（需要 demo 富格式样例，`?demo=1&rich=1`）：

```bash
node scripts/render-check.mjs        # 拦截态 / 放开态截图与 DOM 断言
node scripts/render-check-dark.mjs   # 深色模式主色检查
node scripts/render-check-scroll.mjs # 长正文可滚动、不横向裁切（?rich=2 固定 700px 模板）
node scripts/render-check-folder.mjs # 自定义文件夹按需同步、同角色文件夹不重名
node scripts/sanitize-check.mjs      # 注入回归：阅读器与回复引用两条路径（?evil=1）
```

`sanitize-check` 用的是 `?demo=1&evil=1` 挂的恶意样例（`<img onerror>`、`javascript:` 链接、
`<iframe>`、`<svg onload>`、`<script>`、`<form>`、CSS 远程 `url()`），每条载荷都会写
`window.__dbxXss`，断言的是「标记没出现」而不是「标签被删掉」，改标签名绕不过去。

这些脚本通过 `scripts/browser.mjs` 解析 playwright 与 Chromium，不再写死本机路径。
自动探测失败时用环境变量指定：

```bash
PLAYWRIGHT_CORE=/path/to/playwright-core/index.mjs \
CHROMIUM_PATH=/path/to/chrome \
node scripts/sanitize-check.mjs
```

### 经 DavMail 连 Microsoft 365（OAuth 环境用）

企业租户关掉 basic auth 后，IMAP 只留 `AUTH=XOAUTH2`，插件拿密码登不进去。
可先用 DavMail 做本地协议翻译网关（IMAP/SMTP → EWS），再让插件连 `127.0.0.1`：

```bash
# 1) 解压 DavMail 到 .tools/davmail（需 jar + lib/，已在 .gitignore 里）
#    https://sourceforge.net/projects/davmail/files/davmail/
# 2) 一键登录：自动拉起网关 → 打印设备码并打开浏览器 → 登录成功后自动联调
node scripts/davmail-login.mjs --email you@contoso.com --check --keep-gateway
# 3) 单独跑联调（网关已在跑时）
node scripts/davmail-check.mjs --email you@contoso.com
# 4) 收工
node scripts/davmail-login.mjs --stop
```

- `davmail-login.mjs` 用 `-Duser.home` 把配置沙箱到 `.tools/davmail/home`，不碰真实家目录；
  只监听 `127.0.0.1`，并关闭本地 TLS（自签证书过不了 rustls 的根证书校验）。
- `davmail-check.mjs` 不经过宿主 UI，直接以子进程拉起 sidecar 跑
  `plugin/initialize → account/test → account/add → account/discover → mailbox/sync → mail/list → mail/open`。
- 插件里添加账户时填：IMAP `127.0.0.1:1143`、SMTP `127.0.0.1:1025`、加密方式**无**、密码随意（DavMail 自己走 OAuth）。

## 6.3 同步行为

- 默认引擎（flectar）由 core 管理同步：账户建好后自动同步全部文件夹，回填范围按
  core 的账户历史设置逐账户控制。插件不再提供全局「同步范围 / 首次同步邮件数」开关，
  这两项只在 `MAIL_ENGINE=legacy` 回退时由旧实现使用。
- 打开一个从未同步过的文件夹（`uidValidity = 0`）会自动同步一次；列表空状态的
  「同步此文件夹」按钮、头部刷新都会触发该账户的增量同步。
- 列表分页按 core 的游标逐页读取，深翻页不再在 200 条处断裂；「设置 → 列表每页条数」
  持久化在插件数据目录（`engine/prefs.json`），重启后保留。

## 7. 许可

- 本插件：AGPL-3.0-only（见 `LICENSE`，FSF 标准文本，未作任何改动）。
- 邮件引擎 vendored 自 [flectar/mail](https://github.com/flectar/mail)（AGPL-3.0-only），
  固定 commit 与补丁清单见 `vendor/flectar/UPSTREAM.md`；商标与背书声明见 `NOTICE`。
- 版权归属：Copyright (C) 2026 jinpy.he，见 `NOTICE`。
- 第三方组件、许可证全文与传递依赖中的非 MIT/Apache 组件见 `THIRD-PARTY-NOTICES.md` 与 `licenses/`。

## 8. 致谢

- 感谢 [Flectar Mail](https://github.com/flectar/mail)（AGPL-3.0-only）：本插件的邮件引擎
  `flectar-mail-core` 与 `jmap-client` vendored 自其上游（固定 commit 与补丁见
  `vendor/flectar/UPSTREAM.md`），协议设计、交互与能力对标均以其为参照——没有这个
  优秀的开源项目就没有本插件。
- 感谢 [DBX](https://github.com/t8y2/dbx) 宿主与插件 SDK。
