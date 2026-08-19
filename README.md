# @coldxiangyu163/dsh-web-search-tavily

面向 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的独立 Tavily 搜索 provider bundle。首发仅支持从 GitHub 锁定 commit 安装，不发布 npm。

## 它在 DSH 中扮演什么角色

DSH 的 Web 能力由三类组件组成：

- **Service Definition**：官方 `@deepseek-ai/dsh-web`，拥有 `ctx.web`、provider 选择策略和 `WebError`。
- **Provider + bundle**：本包。它向 `ctx.web` 注册 `tavily`，并通过 `dsh.bundle.patch` 挂载和选择该 provider。
- **Consumer**：官方 `@deepseek-ai/dsh-tool-web`，继续独占模型可见的 `web_search` 工具。

本包不会重复注册 `web_search`，也不会替换官方 Service Definition 或 Consumer。

## 安装

把 `<commit>` 换成已审计的完整 commit SHA：

```sh
dsh plugin --profile web add \
  github:coldxiangyu163/dsh-web-search-tavily#<commit>
```

Git 安装会运行本包自包含的 `prepare` 构建。pnpm 10+ 默认阻止依赖构建；首次安装若提示 `allowBuilds`，把 pnpm 输出的**确切 package key**复制进该 profile 的 `pnpm-workspace.yaml`，例如：

pnpm 打印的 key 会同时包含 package name、Git source 和完整 SHA，形式类似：

```yaml
allowBuilds:
  "@coldxiangyu163/dsh-web-search-tavily@github:coldxiangyu163/dsh-web-search-tavily#<full-sha>": true
```

不要把它缩短成 bare package name；以当前 pnpm 的实际输出为准。然后重新执行 `dsh plugin ... add`。允许构建意味着信任该 commit 在安装时于 agent 沙箱之外执行代码，因此必须锁定并审计 SHA。

验证组合层：

```sh
dsh --profile web --dump-config
```

输出应包含 `# == @coldxiangyu163/dsh-web-search-tavily`、`id: web-search-tavily`，并显示：

```yaml
- id: web
  name: '@deepseek-ai/dsh-web'
  config:
    searchProvider: tavily
```

卸载：

```sh
dsh plugin --profile web remove @coldxiangyu163/dsh-web-search-tavily
```

## 凭据与 keyless 模式

未配置 key 时，provider 使用 Tavily 官方 keyless 请求头：

```text
X-Tavily-Access-Mode: keyless
```

如需 keyed tier，推荐让 DSH credentials seam 解析 `TAVILY_API_KEY`，例如环境变量或 `$DSH_HOME/.credentials.yaml`：

```yaml
TAVILY_API_KEY: tvly-...
```

也可在受控 patch 中配置 `apiKey`；literal key 优先级最高，但不建议把 secret 写入版本控制。provider 每次搜索都会重新从 credentials seam 解析 key，因此轮换无需重启。

## 配置

bundle 已提供可直接运行的默认配置。用户 profile 的 `cordis.patch.yml` 位于 bundle 之后，可覆盖 provider 行或把 `web.searchProvider` 切回其他 provider。

```yaml
- id: web-search-tavily
  name: '@coldxiangyu163/dsh-web-search-tavily'
  config:
    apiKeyEnv: TAVILY_API_KEY
    searchDepth: basic
    numResults: 5
    chunksPerSource: 3
    timeoutMs: 30000
```

| 字段 | 默认值 | 说明 |
|---|---:|---|
| `apiKey` | 未设置 | literal key；仅用于受控部署 |
| `apiKeyEnv` | `TAVILY_API_KEY` | credentials reference |
| `baseURL` | `https://api.tavily.com` | API base URL |
| `allowCustomBaseURL` | `false` | 是否显式信任自定义 HTTPS endpoint |
| `searchDepth` | `basic` | `basic` 或 `advanced` |
| `numResults` | `5` | 请求没有 `maxResults` 时的默认数量，1–20 |
| `chunksPerSource` | `3` | 每个来源的相关片段数，1–3 |
| `timeoutMs` | `30000` | provider 级超时，正整数毫秒 |

## 数据与失败语义

请求始终设置：

- `include_answer: false`
- `include_raw_content: false`
- `include_images: false`
- `redirect: error`

Tavily 排序原样保留；每项只映射 URL、可选标题、摘要和发布日期。numeric score、未知字段和服务端意外返回的 generated answer 不进入模型上下文。响应 body 以字节流读取，超过 2 MiB 时立即取消；成功响应在映射前进行运行时结构与字段校验。畸形 JSON、错误字段类型、非 HTTP(S) URL、过大响应、网络失败和 redirect 均稳定映射为 `WEB_PROVIDER_ERROR`。调用方取消会中止仍在读取的 response body 并映射为 `WEB_ABORTED`，provider timeout 映射为带明确消息的 `WEB_PROVIDER_ERROR`。

## 安全说明与限制

- 自定义 `baseURL` 默认拒绝；启用后仍必须使用 HTTPS，且不能携带 URL credentials、query 或 fragment。启用即表示信任该 endpoint 接收 Tavily key 和查询文本。
- 搜索摘要来自 Tavily，适合发现和引用筛选，不等同于一手来源原文；严谨结论仍需安全的 fetch/extraction provider 验证。
- keyless tier 的额度、速率和可用性由 Tavily 控制；provider 的 `available()` 只做本地可用性判断，不执行网络探测。
- bundle 覆盖 `web` 行的完整 config。它按 DSH `0.1.0-rc.7` 当前只有 `searchProvider` 的 base row 编写；升级 DSH 时应重新核对该行，防止遗漏新增字段。
- 本包仅实现搜索，不实现 Tavily extract/crawl，也不启用官方 `web_fetch`。

## 开发与验证

```sh
pnpm install
pnpm run verify
```

`verify` 运行 typecheck、lint、keyless/mock tests、受影响 source 100% coverage、build 和 pack dry-run。测试不会读取真实 `TAVILY_API_KEY`，也不会调用 Tavily 搜索 API。

## License

MIT
