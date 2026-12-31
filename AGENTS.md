# AGENTS.md — bz sync

通用开发规矩见 `_shared/plugin-dev-rules.md`（先读全文）；本文件只写 bz sync 的领域硬约束、跨插件契约与上架口径，不重复抄通用流程。

## 先读

动代码前先看这几份唯一来源，别凭印象写：

- **契约**：`D:\Obsidian\bz-private\bz-sync\plan\contract-232.md`（范围、v0.1.0 条目、跨插件契约、发版口径）。
- **类型与门面**：`src/api/sync-api.ts`（`SyncApi` 接口与方法清单）、`src/api/sync-api-host.ts`（宿主适配形状）、`src/api/events.ts`（域变更事件）、`src/integration/surface.ts`（BSP 上岛协议）。
- **设置与数据根**：`src/core/settings.ts`（设置形状）、`src/platform/data-root.ts`（库内数据根目录与固定子目录）。
- **入口**：`src/main.ts`（插件装配、门面与宿主接线）。
- **测试基准**：`tests/` 下现有用例；新增行为先落失败用例再写实现。

## 硬约束

1. **不改跨插件门面的形状**：`SyncApi` 的方法名、入参、`ApiResult<T>` 包装不轻易改；宿主探测不到 / 版本旧时必须安全降级，门面任何方法异常收口成 `{ ok:false, message }`，不抛到调用方。
2. **数据根只在库内**：数据根默认 `bz-sync/`，归一化拒绝绝对路径、盘符、上跳、点目录；不写库外路径。
3. **隐私红线**：不接遥测 / 统计 SDK；笔记内容只在配对设备间流转；激活码、私钥、台账、诊断明细不进公开仓库、日志与截图。
4. **样式作用域**：选择器全部收进 `.bz-sync-*` 作用域，颜色只走 `--bz-sync-*` 变量；禁 `!important`、`:has()`、`text-indent`。
5. **第三方许可**：打包进 `main.js` 的运行时依赖必须进 `dependencies`，并登记进 `THIRD_PARTY_NOTICES.md`；`node scripts/check-license.mjs` 通过才算完。新增依赖先归类（运行时 / 开发期），不要把运行时库塞进 devDependencies。
6. **离线兜底**：授权名单 / 授权服务拉不到时按「没拉到」处理，不据此停用已激活设备；断网不丢待同步条目。
7. **多语言**：`src/i18n/zh.ts` 与 `src/i18n/en.ts` 的 key 一一对应、占位符一致；`check:i18n` 门禁兜底，缺 key / 占位符不一致直接失败。
8. **密钥与凭据**：私钥只在私有目录，脚本令牌只从环境变量或专用令牌文件读，不写进仓库文件、默认值、日志与报错。

## 不要做

- 不顺手重构无关模块；不为修一个 bug 改一堆文件。
- 不写死插件名、仓库路径、部署目录；仓库地址取 `_shared/plugins/bz-sync.json`。
- 不在仓库根留临时物；一次性脚本、截图、日志放 `bz-private` 或临时目录。
- 不提交 `main.js`、`dist/`、`node_modules/`、截图、内部设计文档、台账、私钥与令牌。
- 不在公开文档里写本机绝对路径（`D:\...`）。

## 多语言约束

- 文案只走 i18n 包，不把中文 / 英文硬编码进组件。
- 新增文案 key 必须同时进 zh / en 两包；占位符（`{name}` / `{count}`）两边集合一致。
- 英文段要通顺自然，不机翻硬译；中文简洁准确，不写未验证的承诺。

## 用户反馈流程

- 外部反馈先按 0.8 做只读预审；作者本人提的直接改，不走清单点单。
- 反馈与修复跟踪进反馈看板，按「🔄 进行中 / ✅ 已完成」流转；发版后由发版流程回写已发版本。
- GitHub Issue 按实际情况回复 / 关闭；不再套旧反馈模板。

## 真机排查

- 门禁先过：`npm run verify`（lint:obsidian、check:i18n、lint:css、check:tooltip、typecheck、test）。
- 真机重建产物后先 `reload`；桌面 + 移动各走一遍契约场景，逐张打开截图核对。
- 诊断信息从设置页导出；区分「本机没网」与「源不可达」。判不了的写「没覆盖」和原因，不硬判通过。

## 跨插件契约

### syncApi（`app.plugins.plugins['bz-sync'].syncApi`）

- **版本**：门面暴露 `version` 字段；宿主按版本探测，旧版本安全降级。命令前缀 `bz-sync:`。
- **通用入口**：`invoke(action, payload?)`，动作名连字符 / 驼峰都认；`payload.args` 数组或命名参数。
- **方法清单**（详见 `src/api/sync-api.ts`）：

  | 分组 | 方法 |
  |---|---|
  | 状态 | `status`、`snapshot`、`devices`、`unpairDevice` |
  | 冲突 | `conflicts`、`conflictDetail`、`resolveConflict` |
  | 同步控制 | `syncNow`、`pause`、`resume` |
  | 打开视图 | `openCenter`、`openSettings`、`openConflicts`、`openVersions`、`openLedger`、`openPatrons`、`openChangelog`、`openLink`、`links` |
  | 数据 | `backupNow`、`restoreBackup`、`exportDiagnostics`、`changeDataRoot`、`clearCache` |
  | 授权 | `licenseInfo`、`activate`、`deactivate`、`checkLicense` |
  | 元信息 | `commands`、`command`、`manifest` |

- 所有方法返回 `ApiResult<T> = { ok:true, data? } | { ok:false, message }`。

### BSP 上岛（bz-home 灵动岛）

- **Provider id**：`bz-sync`；宿主全局对象 `bz-home:surface`，事件 `bz-surface:host / provider / revoked`。
- **设置 schema**：只用 `switch` / `segment`，item id 全小写。
  - `cards.live`（默认 true）、`cards.conflicts`（默认 true）、`cards.ambient`（默认 true）；
  - `privacy.mask`（默认 true）。
- 宿主不在（没装 / 没开）时整段安静退出，不影响同步本身。

### 域变更事件

- 事件名 `bz:domain-changed`，detail `{ plugin: 'bz-sync', domain: 'sync' }`；document 与 window 双投。
- 同步完成、新冲突、设备上下线、暂停切换、授权变化时派发；节流版见 `createThrottledDomainEmitter`。

### 库内数据根目录

默认 `bz-sync/`（设置里可换库内文件夹），固定子目录：

```
bz-sync/
├── manifest.json   # 容器标记（schema / plugin / createdAt）
├── versions/      # 历史版本
├── recovery/      # 恢复与回放缓存
├── conflicts/     # 冲突条目
├── trash/         # 回收站
├── ledger/        # 同步台账
├── backup/        # 备份快照
└── diagnostics/   # 诊断信息
```

## 上架

### 版本号同步

- `manifest.json` 的 `version`、`versions.json`、`package.json` 版本逐字一致；`minAppVersion` 与 `versions.json` 对齐。
- tag 与 manifest.version **逐字相同、不带 `v`**；不打 `v0.1.0` 这类前缀。

### Release 三件套

- Release 资产：`main.js`、`styles.css`、`manifest.json`，随 tag 上传；CI 跑 attestation 构建来源签名。
- 发布构建走 `node esbuild.config.mjs production`；BUILD_TAG 默认只取 manifest.version，保证 CI 与本地产物 digest 一致。

### 社区目录预审与审核硬约束

- 送审前过 `docs/community-review.md` 自检清单；README、PRIVACY、manifest、版本号、截图、许可齐全。
- 审核硬约束：无遥测、无宿主样式污染、无写死色值、图标按钮有无障碍名、文案双语对齐、产物无 Node.js `fs` 直访、体积在限额内。
- 描述用英文，长度与口径对齐 bz 全家桶其他插件；`fundingUrl` 与仓库链接就位。

### Gitee 镜像

- 镜像仓库 `ntbl/bz-sync`（对应 GitHub `yeshimei/bz-sync`）；`scripts/push-gitee.mjs` 推代码 / tag / Release / 三件套资产。
- 顺序闸：只镜像 GitHub 上已转正的 Release；令牌只从 `GITEE_TOKEN` 环境变量或 `~/.gitee-token-bz-sync` / `~/.gitee-token` 读，掩码不出现在日志与报错。

### 公告口径

- 发版公告只写版本更新内容（功能 / 优化 / 修复），不发主题表、不圈选；反馈帖回写由发版流程自动完成。
- 宣传口径与 README / PRIVACY 一致：不承诺未上线的能力，网络行为逐项对得上。

## 入库口径

- `AGENTS.md` 随仓库入库（已从 `.gitignore` 放行）；改完本文件要让后续代理读得到。
- 公开仓库只放源码、工程配置、`manifest.json`、`versions.json`、`README*`、`LICENSE`、`docs/note-v*.md`、`docs/license.json`、`docs/revoked.json`、README 引用的产品截图。
