# dsh-valley-gate · 谷时开关

给 DeepSeek Harness（DSH）输入栏加一个 **谷时** 开关：选中时，纯文本消息先进入当前会话的持久队列，**按发送顺序逐条执行**。峰时发送的等到下一个谷时才启动；谷时发送的也先在插件队列里排好，上一条任务真正结束后才自动发送下一条，不抢跑、不塞进 DSH 自带的原生排队。不选中时照常立刻执行。

## 谷时怎么算

全部按 **北京时间（Asia/Shanghai）** 的固定口径计算，不受电脑所在时区影响：

- **峰时**：周一至周五 09:00–12:00、14:00–18:00
- **谷时**：其余所有时段（午间 12:00–14:00、夜间、周六和周日全天）

例如周三 10:00 发出的消息会排到当天 12:00；周三 15:00 发出的消息会排到当天 18:00。到点时如果因为关机或睡眠错过了谷时，下次启动后会在当前谷时补发；如果已经又进入峰时，就顺延到下一个谷时。

## 使用

1. 输入框右侧有一个 **谷时** 按钮，按会话分别记忆开关状态。
   - 未选中：消息立刻执行。
   - 选中且当前为谷时：按钮显示「谷时 ✓」。空闲时，第一条消息立即开始；上一条还在运行时，后面发的消息留在「谷时队列」里，面板显示「等待上一条完成，随后自动执行…」。上一条结束后，下一条自动接上，仍然一次只跑一条。
   - 选中且当前为峰时：按钮显示「谷时 12:00」等下次谷时时间，消息进入队列，当前对话不会开始执行。
2. 有排队消息时，输入框上方出现「谷时队列」面板。每条可以 **立即执行**（失败条目显示「重试」）或 **取消**（失败条目显示「删除」）。「立即执行」也不能越过正在运行的上一条：前面的任务结束后它才启动。
3. 取消选中开关时，这个会话里还在等待的普通消息会立刻按顺序投递：空闲不久等，正忙则仍等上一条结束。其它会话的队列不受影响。已经是失败状态的条目仍留在面板里，等用户重试或删除。

到点且该会话空闲后，插件通过 DSH 自己的会话消息入口，把**原文作为一条普通用户消息**放回同一个会话（队列模式）。因此模型、人格、工具权限、上下文都沿用原会话；不是另开一个会话，也不会改名或改正文。

插件通过 DSH 的实时 Agent 状态判断上一条是否真正结束；正在运行、等待工具或等待你审批的轮次都算未结束。判断状态出错时也是宁可等待，不会抢跑。

## 边界

- 拦截的是输入栏提交的**普通纯文本消息**。带附件的消息、空白「继续」、DSH 斜杠命令，以及系统、定时任务或其它插件直接发出的消息仍走原路径，不受本开关影响。
- 入队时丢弃原提交的 `steer` 等模式，到点统一以 `queue` 模式投递。排队期间想立刻执行，请用面板上的「立即执行」或关闭开关。
- **同一会话严格串行，不同会话互不阻塞。** 开启时，谷时连续发送的多条消息也是第一条先跑，后面的留在插件面板里等上一条完成，不会一起进入 DSH 的原生排队。
- 开关只决定消息**何时开始**。已经在谷时启动的任务如果一直运行到峰时，不会被暂停或中断；但上一条结束后如果已经是峰时，仍在等待的普通消息会顺延到下一个谷时才自动开始（用户点过「立即执行」或关闭开关而强制唤醒的除外）。
- 到点投递失败会保留原文、失败原因和重试按钮，不会无休止地消耗重试；用户也可以先点「立即执行」。
- 队列落盘在 `DSH_HOME/storages/dsh-valley-gate/<profile>.json`。DSH 退出再启动后，开关、待执行正文都在；上次投递途中中断的条目会恢复为待执行，并复用同一个 `requestId` 防止重复注入。
- 网页半边依赖宿主半边。插件未加载、服务不可达或响应异常时，开启状态的提交会报错并保留草稿，不会因出错而在峰时偷偷立即执行。

## 安装

本插件支持 desktop 和 web 两个 profile，两边的安装命令相同，只需换 `--profile`。从 [GitHub Releases](https://github.com/Codening152/dsh-valley-gate/releases/tag/v0.2.0) 下载 `dsh-valley-gate-0.2.0.tgz`（或在本仓库执行 `pnpm pack`），再把 `<安装包绝对路径>` 换成实际路径：

```powershell
dsh plugin --profile desktop add "file:<安装包绝对路径>/dsh-valley-gate-0.2.0.tgz"
dsh plugin --profile web add "file:<安装包绝对路径>/dsh-valley-gate-0.2.0.tgz"
```

`dsh plugin` 会把后面的参数转交给该 profile 的 pnpm。desktop profile 使用本地 tarball 的 `file:` 依赖，不要用 `link:` 或 junction。安装后确认对应 profile 的 `package.json`：`dependencies` 里有 `dsh-valley-gate`，`dsh.profile.bundles` 里有 `dsh-valley-gate`。如果没有自动加入 bundles，手动把 `dsh-valley-gate` 加进 `dsh.profile.bundles`。

> desktop 和 web 共用同一个 `DSH_HOME`。两边都装好即可，但建议平时只用一边发前台消息；两边同时开着同一个谷时开关时，各自有自己的队列文件，互不抢条目，但都可能向共享会话投递，且同一个会话会出现两个「谷时」按钮。

安装或更新后需要重启 DSH 才会加载新代码：desktop 要完全退出（含托盘），web 要重启 `dsh web`；重启后刷新已打开的页面。

卸载（两个 profile 分别执行）：

```powershell
dsh plugin --profile desktop remove dsh-valley-gate
dsh plugin --profile web remove dsh-valley-gate
```

## 数据与接口

- 队列文件：`$DSH_HOME/storages/dsh-valley-gate/desktop.json` 与 `web.json`（按实际 `DSH_HOME` 和 profile 名生成）。只清理该插件的数据时，删除这两个文件不会影响 DSH 其它数据。
- 宿主 HTTP API 前缀：`/dsh-valley-gate/api`。
  - `GET /health`
  - `GET /state?sessionId=...`
  - `POST /toggle` `{ sessionId, enabled }`
  - `POST /enqueue` `{ sessionId, text, clientKey }`
  - `POST /cancel` `{ sessionId, id }`
  - `POST /run-now` `{ sessionId, id }`

## 开发与测试

不需要构建步骤。`lib/host.js` 是宿主 ESM 入口，`lib/client.js` 通过客户端 `window.__ModuleLoader__.load` 直接装载，`lib/time.js` 是纯时间规则。`cordis.patch.yml` 把插件插进 profile 的 bundle。

```powershell
node --test tests/*.test.mjs
```

测试覆盖：北京时间边界与跨周末/跨月、峰时入队与谷时投递、**谷时连续消息的会话内串行排队与自动续跑**、跨会话不阻塞、跨到峰时顺延、重启恢复与幂等 `requestId`、关闭开关立即执行、失败重试、运行状态读取失败时保守等待、面板文案与客户端拦截/卸载恢复。要重新打包，在插件目录执行 `pnpm pack`（`dsh plugin` 安装的 tarball 不会再带测试和开发目录，只含 `lib`、`cordis.patch.yml` 和本说明）。
