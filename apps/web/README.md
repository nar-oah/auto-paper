# Auto Paper 课程页

SvelteKit 服务端通过 `cloudflare.config.ts` 配置的两个 Service Binding 读取数据、提交课程同步和论文要求分析任务。

- `COURSE_SYNC` 提供最新同步状态、当前课程、候选附件和原件下载，以及考试、作业的纯文本正文。
- `REQUIREMENT_ANALYSIS` 每次加载通过 `GET /analyses` 一次读取当前资料的分析状态及结构化结果。页面按课程、节点、来源类型、资料 ID 和 SHA-256 匹配，避免刷新时显示旧资料的结果。

一门课中至少有一份资料分析成功且 `requirement` 非空，课程才显示“已获取论文要求”。每份“论文要求”默认折叠，点击可独立展开或收起。题目和要求按原顺序展示，未给出的提交信息显示“未说明”。附件可下载原件，考试和作业可展开查看原文。

资料区分未分析、等待分析、分析中、已识别、已分析但未发现论文要求、分析失败和获取失败。分析服务不可用时，仍可查看考试和作业原文、下载已同步的附件。页面会提示加载错误，单条结果格式异常只影响对应的资料。若提示论文分析数据表尚未初始化，请检查两个 Worker 是否绑定了同一 D1 数据库，并确认已应用[数据库迁移](../../migrations)。

## 手动同步

**真实同步可能启动学校的考试或作业计时。** 确认允许后，点击页顶的“同步课程”。SvelteKit Server Action 通过 `COURSE_SYNC` 调用 [`POST /sync`](../../workers/course-sync/README.md#手动同步和内部接口)。提交和同步期间按钮禁用。若已有同步在进行，页面会提示并跟踪现有批次。请求失败时，先刷新查看最新状态再重试。

只要课程同步还在进行，或仍有资料在排队或分析中，页面就会在可见时每 5 秒自动刷新同步状态、课程列表和论文要求。任务全部结束后，自动刷新停止。“刷新数据”只重新读取页面数据，不会触发同步或重新分析。

## 手动分析

点击页顶的“重新分析全部课程”或课程卡片中的“重新分析”，可处理未分析、分析失败或已分析但未发现论文要求（`requirement: null`）的资料。只使用当前目录中已同步的 DOC、DOCX 原件和考试、作业正文，跳过已提取论文要求、排队中或分析中的资料。相同内容共享分析结果，提交数按任务统计。

重新分析时，页面向同一课程页提交 `POST /?/reanalyze` 表单，沿用站点访问控制和 SvelteKit 的同源表单校验。表单只需一个 `target`，取值为 `all` 或正整数课程 ID。浏览器无法指定内部路径或强制覆盖某份结果。SvelteKit 通过 `REQUIREMENT_ANALYSIS` 调用[现有内部接口](../../workers/requirement-analysis/README.md#内部接口)，无需给分析 Worker 添加公网路由或给 Web 添加存储绑定。

两种操作都通过 `POST /analyses/reanalyze` 提交。单门课程附加 `?courseId=<课程 ID>`，全部课程省略该参数。若响应中 `nextCursor` 非空，下一页保留课程范围并追加 `after`。分析 Worker 在 D1 中按内容和版本做原子条件写入，与其他实例和课程同步并发时只投递本次成功登记的任务。

提交时按钮暂时禁用，随后显示已确认的投递数或错误。部分投递失败时先核对最新状态，再按需重试。

## 本地验证

在仓库根目录安装依赖后执行以下命令。

```sh
pnpm install --frozen-lockfile
cd apps/web
pnpm check
pnpm lint
pnpm test
pnpm build
```

测试使用本地模拟绑定，覆盖按钮状态、课程范围校验、分页、并发提交和错误反馈，不访问学校或调用模型。联调时在仓库根目录应用本地迁移，再分别在三个终端运行以下开发命令。

```sh
pnpm db:migrate:local
pnpm dev:analysis
pnpm dev:sync
pnpm dev:web --host 127.0.0.1
```

根脚本使用项目级 `.cloudflare/registry/`，两个 Worker 的 Vite 配置分别允许内部主机名 `course-sync` 和 `requirement-analysis`。若单独在子项目启动，需将三个进程的 `CLOUDFLARE_DEV_REGISTRY_PATH` 设为同一绝对路径。首次升级时先按[根目录说明](../../README.md#d1-与本地存储)保留已有本地数据。
