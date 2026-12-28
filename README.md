# Auto Paper

[课程同步](workers/course-sync/README.md)将课程和资料保存到 D1 和私有 R2，通过队列通知[论文要求分析](workers/requirement-analysis/README.md)。[课程页](apps/web/README.md)通过四个 Service Binding 提交任务、读取结果、下载原件和[管理论文源文件](workers/paper-management/README.md)。同步、分析与论文管理共用[当前课程和分析版本规则](packages/analysis-schedule/current.ts)及[数据库迁移](migrations/)。

[论文生成](workers/paper-generation/README.md)与上传共用 [Markdown 和图片校验](packages/paper-source/markdown.ts)，在 Browser Run 中一次打印 HTML 封面和正文。课程页可生成、重新生成和下载当前版本的 PDF。字体、论文及最终 PDF 均保存在私有 R2。

## 安装与检查

在仓库根目录使用 Node.js 24.22.3 和 pnpm 12.30.1。Cloudflare CLI 由工作区依赖提供，脚本通过 `pnpm exec cf` 调用。以下命令无需 Cloudflare 账户或学校凭据。

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm test
pnpm build
```

`check` 从各自的 `cloudflare.config.ts` 生成 Worker 类型，检查 TypeScript、格式和 lint。四个 Worker 使用 Vite Plus 和 Cloudflare Vitest 插件在隔离的 workerd 存储中运行测试。构建只生成本地产物，CI 另在本地验证 D1 迁移。

## D1 与本地存储

四个 Worker 在仓库根目录的 `.cloudflare/state/` 共用 D1 和 R2。**升级旧工作树时，先停止本地服务并备份状态。** 若要沿用旧数据，在首次运行迁移或启动服务前，将旧的 `workers/course-sync/.wrangler/state/` 整个目录复制为根目录的 `.cloudflare/state/`，保留其下的 `v3/` 层级。若新目录已存在，先核对两边的数据，不要覆盖、合并数据库文件或删除旧目录。原有 `.dev.vars` 留在各自 Worker 目录。

```sh
pnpm db:list:local
pnpm db:migrate:local
```

本地命令使用现有数据库 ID 和 `--local --persist-to .cloudflare/state`。cf 在根目录读取 `migrations/*.sql`，按原文件名对照 `d1_migrations`，只应用待执行的文件。新迁移接续编号，已应用的文件保持原名和内容。

`pnpm db:list:remote` 和 `pnpm db:migrate:remote` 分别查询和修改云端的 `auto-paper-db`，仅在准备发布并确认目标账户后手动运行。无需重新创建数据库、存储桶、队列或 Secrets。

## 本地联调

生成 PDF 前按[字体与本地验证](workers/paper-generation/README.md#字体与本地验证)准备四个字体。可用 `pnpm verify:pdf` 单独验证本地 Chromium 的排版，无需启动开发服务或访问云端。

### 课程页与四个内部服务

完成本地迁移后，在五个终端按以下顺序启动，等前一个服务打印本地地址后再启动下一个。多个 Worker 同时访问本地共享存储时可能出现 `SQLITE_BUSY` 或 `SQLITE_BUSY_RECOVERY`。等服务就绪后检查接口状态，必要时重试失败的操作，无需删除状态文件。

根脚本统一使用项目级 `.cloudflare/registry/` 发现本地队列消费者和 Service Binding。

```sh
pnpm dev:analysis
pnpm dev:sync
pnpm dev:paper
pnpm dev:generation
pnpm dev:web --host 127.0.0.1
```

在另一个终端检查三个列表 API，空库应返回 `{"ok":true,"data":[]}`。用浏览器打开 Web 开发服务打印的地址即可查看课程页。

```sh
curl -fsS http://127.0.0.1:8787/courses
curl -fsS http://127.0.0.1:8791/analyses
curl -fsS http://127.0.0.1:8793/papers
```

远程 AI 默认关闭。“手动添加课程”可上传一份 DOC 或 DOCX 并自动安排分析。首页的“同步课程”通过 Microlink 读取学校公布的在线、劳动和公益课程平台地址，手动发起全量同步，“刷新数据”只读取已有数据。**真实同步可能启动学校的考试或作业计时。** 仅在确认允许后，按照[真实联调说明](workers/course-sync/README.md#配置与真实联调)准备 Secrets、启用所需的 AI 绑定并运行 `pnpm verify:sync`。日常验证使用 `pnpm test`。

## 论文管理与发布

[论文管理 Worker](workers/paper-management/README.md) 使用原有的 `auto-paper-db` 和 `auto-paper-files`，通过 Web 的 `PAPER_MANAGEMENT` 绑定提供服务。PDF 生成和下载使用 `PAPER_GENERATION`，仅允许读取当前论文版本。课程页可下载待编写课程的 `requirements.zip`、上传文件夹或 ZIP、单独管理源文件，批量生成和下载未提交的 PDF，并独立记录是否已提交。操作步骤见[课程页说明](apps/web/README.md#论文管理)。

升级前请等待当前同步和生成任务结束，确认 Cloudflare 账户、数据库与私有字体后，先应用所有待执行的迁移，再发布四个内部 Worker 和 Web。`0005_course_sources.sql` 将已有课程归为 `online`，保留课程 ID 和文件引用。`0006_pdf_generation.sql` 为生成中的论文记录版本和过期时间。无需新增 Secrets、队列或公网路由。

```sh
pnpm db:list:remote
pnpm db:migrate:remote
pnpm deploy:analysis
pnpm deploy:sync
pnpm deploy:paper
pnpm deploy:generation
pnpm deploy:web
```
