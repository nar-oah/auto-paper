# Auto Paper 课程页

SvelteKit 服务端通过 `cloudflare.config.ts` 配置的两个 Service Binding 读取数据。

- `COURSE_SYNC` 提供最新同步状态、当前课程、候选附件和原件下载。
- `REQUIREMENT_ANALYSIS` 每次加载通过 `GET /analyses` 一次读取当前附件的分析状态及结构化结果。页面按课程、节点、附件 ID 和 SHA-256 匹配，避免刷新时显示旧文件的结果。

一门课中至少有一份已下载附件分析成功且 `requirement` 非空，课程才显示“已获取论文要求”。每份要求可独立展开或收起，题目和要求按原顺序展示，未给出的提交信息显示“未说明”。多个文件分别保留原件下载链接。

附件区分未分析、等待分析、分析中、已识别、已分析但未发现论文要求、分析失败和下载失败。分析服务不可用时，仍可查看课程并下载已同步的原件。点击“刷新数据”重新读取状态。页面不开放补充分析、重新分析或重试接口，相关操作见[分析 Worker 说明](../../workers/requirement-analysis/README.md)。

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

测试使用本地模拟绑定加载页面，并对服务端渲染的课程卡片进行断言，不访问学校或调用模型。使用 `pnpm dev` 联调时需要两个本地 Worker 提供对应服务。
