# 用户自建完整流程：第三条通道

## 状态

已接受

## 背景

用户原话：「然后这个咱们的流程插件 最好是提供一个skills 来配置流程 说实话点ui新建的模式
太麻烦了 我希望我能直接跟ai对话来创建流程」。

在本次改动之前，流程定义只有两个来源：

| 来源 | 位置 | 能力 |
| --- | --- | --- |
| 系统流程 | `<package>/flows/`（随包发布，只读） | 完整 FlowSpec |
| 用户覆盖 | `$DSH_HOME/config/flowboard/user-flows/` | **只能改已有流程的差异字段** |

代码事实：`loadFlows` 的覆盖分支按文件名去 `systemFlows` 里找同名系统流程
（`src/lib/flows.js`，`override-unknown-flow`），找不到就拒绝；`applyFlowOverride`
又拒绝新增步骤（`override-unknown-step`）。也就是说用户目录里**写不出一条新流程**，
只能覆盖内置流程里的步骤字段。系统流程目录位于安装包内且禁写，因此「对话创建新流程」
没有落地位置——必须新增第三条通道。

[ADR 0002](0002-deterministic-flow-spec.md) 定下 FlowSpec 是封闭字段集的数据，
不是程序；[ADR 0008](0008-workflow-engine-veto.md) 明确否决了把宿主编排引擎接回插件。
新通道不能靠放宽这两条不变式来换取「能新建流程」。

## 决策

新增 `$DSH_HOME/config/flowboard/flows/`（`config` 类目，`src/lib/paths.js` 的
`customFlowsDir` / `CUSTOM_FLOWS_DIR_NAME`）。它和随包发布的 `<package>/flows/`
同名但**不同位置**：一个是用户可写的 home 目录，一个是安装包内只读目录。
一个 `<name>.json` 就是一条**完整** FlowSpec，文件名（去 `.json`）必须等于 `name`。

加载顺序固定为 **system → custom → user-overrides**：

1. 系统目录：原有逻辑不变，产物同时收进 `flows` 与 `systemFlows`。
2. `customDir`：每个顶层 `.json` 走完整
   `validateFlowSpec(raw, { source: 'user', file, allowBoundedCycles: true })`，
   **十条规则全跑**，不做任何「差异合并」。`baseDir` 由 `file` 推出，因此
   `prompt_file` 相对 custom 目录解析，并复用 `checkPromptFile` 既有机制：
   禁绝对路径、禁 `..` 段、解析后不得逃出目录、真实路径（符号链接）也不得逃出目录、
   文件须存在可读且非空。
   与系统流程同名时记 `duplicate-flow` 并**整体跳过该文件**，系统流程不受影响；
   文件名不匹配 `FLOW_NAME_PATTERN` 或 `name` 与文件名不一致时按规则 1 拒绝。
   任一文件校验失败只让自己不进 `flows`，错误进 `errors`，其余流程照常加载。
3. `userDir`（用户覆盖）：原有逻辑逐字保留，`applyFlowOverride` 仍只从
   **`systemFlows`** 取基线。自建流程不会成为覆盖基线。

**override 不变式未改**：覆盖仍然只对系统流程的差异字段生效，仍在内存里合成，
仍绝不回写系统文件；`applyFlowOverride`、`revalidateMerged`、`normalizePatch`
的实现与语义一律未动。第三条通道是**并列的完整定义来源**，不是覆盖的推广。

配套新增 `createFlowSpecStore(dir)`（`src/lib/flows.js`），作为该目录的读写端口，
形状照 `createFlowOverrideStore`：`fileOf(name)` 用 `FLOW_NAME_PATTERN` 拦穿越，
`write()` 复用 `store.js` 的 `atomicWrite` 原子替换，`read()` 读不到返回 `null`，
`remove()` 删除定义。端口只知道 `dir`，从不指向系统流程目录。
`defaultCustomFlowsDir(env)` 与 `defaultUserFlowsDir(env)` 共用同一套 home 推导。

本改动零新增依赖、零外部服务、零内网字样，不写系统流程目录，不改
`index.js` 的 `reloadFlows`（接线由后续接线卡完成）。

## 理由

1. **不破坏可审计性。** 自建流程与系统流程用同一个校验器、同一套封闭字段集、
   同一套提示词文件边界，因此仍是能读、能 diff、能评审的数据，没有新的求值器。
   把「对话创建」实现为「让 AI 写一份符合 FlowSpec 的 JSON 文件」即可，
   无需在流程推进链路里引入脚本或编排引擎，符合 ADR 0001/0002/0008。
2. **用户工作放在 `config`。** 按既有路径分层：账本在 `data`，审计在 `state`，
   人/AI 手写、可 diff 的定义在 `config`。丢失 `config` 只丢用户自己的定义，
   不影响正在跑的流程账本与随包系统流程。
3. **系统流程不可被劫持。** 同名冲突时系统定义优先并报 `duplicate-flow`，
   避免用户目录里的同名文件静默替换随包流程；覆盖也仍然只认 `systemFlows`，
   不会意外叠加到自建流程上。
4. **故障隔离。** 一条坏的自建流程只禁用自己，其余系统流程、其余自建流程、
   覆盖后的系统流程照常启动，与系统目录校验失败的既有行为一致。

## 代价与边界

- 自建流程与系统流程同名时**不能用同名覆盖**，必须换名字；要改系统流程仍走
  `user-flows/` 覆盖通道。这是有意的：两条通道的语义不混淆。
- 自建流程不参与覆盖基线，所以不能对自建流程再做「差异覆盖」；要改就改完整定义。
- 提示词文件只能放在自建目录内（含其子目录），不能引用目录外文件；
  符号链接指向目录外同样拒绝。
- 本次只提供 core 的加载、校验与读写端口；面板/技能层的对话式创建与
  `reloadFlows` 接线属于后续工作，不在本 ADR 的实现范围内。

## 可证伪条件

- 若 `customDir` 写入一条合法定义后 `loadFlows({ systemDir, userDir, customDir })`
  的 `flows` 不含它，或含它但字段缺失/未走十条规则，本决策不成立。
- 若同名自建文件使系统流程的生效定义发生变化，或覆盖开始作用于自建流程，
  则 **override 不变式未改** 这一结论不成立。
- 若一条坏的自建流程导致其他流程一起被拒绝，故障隔离结论不成立。
- 若 `prompt_file` 的绝对路径、`..` 穿越或符号链接逃逸能被加载成功，
  提示词边界结论不成立。
