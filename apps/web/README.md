# Auto Paper 课程页

SvelteKit 服务端通过 `cloudflare.config.ts` 配置的两个 Service Binding 读取数据和提交分析任务。

- `COURSE_SYNC` 提供最新同步状态、当前课程、候选附件和原件下载。
- `REQUIREMENT_ANALYSIS` 每次加载通过 `GET /analyses` 一次读取当前附件的分析状态及结构化结果。页面按课程、节点、附件 ID 和 SHA-256 匹配，避免刷新时显示旧文件的结果。

一门课中至少有一份已下载附件分析成功且 `requirement` 非空，课程才显示“已获取论文要求”。每份要求可独立展开或收起，题目和要求按原顺序展示，未给出的提交信息显示“未说明”。多个文件分别保留原件下载链接。

附件区分未分析、等待分析、分析中、已识别、已分析但未发现论文要求、分析失败和下载失败。分析服务不可用时，仍可查看课程并下载已同步的原件。

## 手动分析

点击页顶的“重新分析全部课程”或课程卡片中的“重新分析”，可补齐首次分析并重试失败任务。只使用当前目录中已下载的 DOC、DOCX 原件，无需重新同步课程或下载附件。已成功分析的文档一律跳过，包括未发现论文要求的文档。相同内容共享分析结果，提交数按任务统计。

页面只向同一课程页提交 `POST /?/reanalyze` 表单，沿用站点访问控制和 SvelteKit 的同源表单校验。表单只需一个 `target`，取值为 `all` 或正整数课程 ID。浏览器无法指定内部路径或强制覆盖某份结果。SvelteKit 通过 `REQUIREMENT_ANALYSIS` 调用[现有内部接口](../../workers/requirement-analysis/README.md#内部接口)，无需给分析 Worker 添加公网路由或给 Web 添加存储绑定。

- **全部课程**先调用 `POST /analyses/retry`，再调用 `POST /analyses/backfill`，分别按 `nextCursor` 翻页。由 Worker 在 D1 中按内容和版本做条件写入、恢复超时任务并投递队列。
- **单门课程**先读取最新的 `GET /analyses`，只选该课的 `unanalyzed` 和 `failed`，按 SHA-256 去重后逐份调用 `POST /courses/:courseId/materials/:nodeId/:materialId/reanalyze`。现有单附件接口会无条件替换任务。页面和同一 Web 实例会拦截重叠提交，但跨实例或与同步任务并发时，查询与投递之间仍可能发生状态变化。严格的跨实例去重需要分析 Worker 支持按课程或附件进行条件投递。

提交时按钮暂时禁用，随后显示已确认的投递数或错误。部分投递失败时先核对最新状态，再按需重试。页面可见且有等待中或执行中的任务时，每 5 秒自动刷新一次，完成后停止。也可点击“刷新数据”手动查看。刷新只读取状态，不会再次提交。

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

测试使用本地模拟绑定，覆盖按钮状态、课程范围校验、去重、分页、并发提交和错误反馈，不访问学校或调用模型。使用 `pnpm dev` 联调时需要两个本地 Worker 提供对应服务。
