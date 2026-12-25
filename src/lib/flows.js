/**
 * FlowSpec —— 封闭字段集的流程定义：加载、校验、叠加用户覆盖。
 *
 * 设计约束见 `docs/adr/0002-deterministic-flow-spec.md`：
 *
 * - FlowSpec 是**数据**，不是程序。没有表达式、没有脚本、没有求值器。
 *   流程推进完全由 `entry` + `steps` 这张跳转表决定。
 * - 字段集是**封闭**的：顶层与步骤的未知字段一律拒绝（不忽略、不透传）。
 * - 提示词只有两个来源，且必须恰好一个：`prompt`（内联）或 `prompt_file`
 *   （相对流程文件所在目录解析，禁止绝对路径与 `..` 穿越）。
 * - 失败归因词表固定四个值：`product` / `test` / `environment` / `unknown`。
 * - 生效定义 = 系统定义叠加用户覆盖的**差异字段**，在内存里合成，**永不回写系统文件**。
 * - 另有一条**用户自建完整流程**通道：`$DSH_HOME/config/flowboard/flows/`，
 *   一个 `.json` 就是一条完整流程，走与系统流程完全相同的十条规则校验；
 *   详见 `docs/adr/0009-user-authored-flows.md`。它与覆盖通道互不相干。
 *
 * ## 导出 API（供 P1-6 执行器 / P1-9 面板调用）
 *
 * - `loadFlows({ systemDir, userDir, customDir })` → `{ flows: Map<string, FlowSpec>, errors: FlowError[] }`
 *   按 system → custom → user-overrides 顺序扫描，返回**全部通过校验**的流程；任何一条流程校验失败，
 *   都不进 `flows`，只出现在 `errors` 里（带 `file` / `flow` / `rule` / `message`）。
 * - `validateFlowSpec(raw, options)` → `{ ok, spec, errors }`
 *   校验一份流程定义。`options`：`{ source, file, baseDir, allowBoundedCycles }`。
 * - `applyFlowOverride(systemSpec, overrideRaw, options)` → `{ ok, spec, errors }`
 *   把一份用户覆盖叠加到已通过校验的系统流程上。
 * - `defaultSystemFlowsDir()` / `defaultUserFlowsDir(env)` / `defaultCustomFlowsDir(env)`
 *   → 内置流程目录、用户覆盖目录与用户自建流程目录的默认位置。
 * - 常量：`FLOW_FIELDS`、`STEP_FIELDS`、`FAILURE_KINDS`、`DONE`、
 *   `FLOW_NAME_PATTERN`、`STEP_NAME_PATTERN`、`TIMEOUT_PATTERN`、以及三个默认值。
 *
 * ## 用户覆盖文件格式（定稿）
 *
 * 覆盖文件放在 `$DSH_HOME/config/flowboard/user-flows/`，**一个文件对应一条流程**，
 * 文件名（去 `.json`）就是被覆盖的流程名。结构：
 *
 * ```json
 * {
 *   "name": "review-loop",
 *   "entry": "review",
 *   "steps": {
 *     "review": { "max_runs": 3, "timeout": "45m" },
 *     "fix": { "on_fail": { "product": "fix", "test": "done" } }
 *   }
 * }
 * ```
 *
 * - `name` 可省略；写出来时必须与文件名一致，且必须与被覆盖的系统流程同名
 *   （**不允许改流程名**）。
 * - `entry` 可省略；写出来时必须是该流程里已有的步骤名。
 * - `steps` 里出现的步骤必须**已经存在**——**不允许新增步骤**。
 * - 步骤对象里**只写要改的字段**；没写出来的字段保持系统值。
 * - 字段取值与系统流程同一套封闭字段集：出现未知字段、未知目标、非法跳转、
 *   非法时长，一律拒绝启动这条流程，并给出明确原因。
 * - `on_fail` 两边都是归因映射对象时**按归因逐项合并**（只写要改的那几项）；
 *   否则整字段替换。
 * - `prompt` 与 `prompt_file` 互斥：覆盖里写了 `prompt` 就丢掉系统的 `prompt_file`，
 *   反之亦然。
 * - 覆盖文件里的 `prompt_file` **相对覆盖文件所在目录**解析，同样禁止绝对路径
 *   与 `..` 穿越。
 * - 叠加后的生效定义**重新走一遍全部十条规则**；不通过就整条流程拒绝启动。
 * - 任何情况下都**不会回写系统文件**：生效定义在内存里合成。
 *
 * ## 一处需要显式说明的规则调和（规则 4 与内置流程）
 *
 * 规则 4 的字面表述是「`entry` 沿 `on_pass` 无环且必然抵达 `"done"`」，
 * 而内置的 `review-loop` 恰好是 `review → fix → review` 的回环。
 * 若把「无环」读成「图里不许有任何环」，内置流程自己就会被自己的校验器拒掉。
 * 因此这里把规则 4 落成**无界环**语义：
 *
 * - 跳转图（`on_pass` + `on_fail` 的全部边）里的环，只有当环上**至少一个步骤的
 *   `max_runs > 1`** 时才是合法的——也就是这个环由步骤的运行预算兜底，
 *   跑满预算即终止，不会无限自转；
 * - 环上所有步骤的 `max_runs` 都是 1（即无界环）时拒绝加载；
 * - `entry` 沿 `on_pass` 既没抵达 `"done"`、也没进入合法有界环时（例如中途某个步骤
 *   缺 `on_pass`）拒绝加载。
 *
 * `allowBoundedCycles: false` 可以退回严格无环语义；内置流程在严格模式下会被拒绝。
 *
 * @module dsh-flowboard/src/lib/flows
 */

import fsp from 'node:fs/promises'
import {
  accessSync,
  constants as fsConstants,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'

import { atomicWrite } from './store.js'
import { SYSTEM_FLOWS_DIR, flowboardPaths } from './paths.js'

/** 终态关键字：一条流程走到这里就结束。 */
export const DONE = 'done'

/** 流程名字面量：只允许小写字母、数字与连字符，且不能以连字符开头。 */
export const FLOW_NAME_PATTERN = /^[a-z0-9][a-z0-9-]*$/

/** 步骤名字面量：在流程名字面量之外额外允许下划线。 */
export const STEP_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]*$/

/** 超时时长字面量：整数 + 单位，单位只有 ms / s / m / h。 */
export const TIMEOUT_PATTERN = /^\d+(ms|s|m|h)$/

/** 失败归因词表：封闭四值，词表外一律拒绝。 */
export const FAILURE_KINDS = Object.freeze(['product', 'test', 'environment', 'unknown'])

/** 流程顶层封闭字段集。 */
export const FLOW_FIELDS = Object.freeze(['name', 'entry', 'steps'])

/** 步骤封闭字段集。 */
export const STEP_FIELDS = Object.freeze([
  'prompt',
  'prompt_file',
  'on_pass',
  'on_fail',
  'max_runs',
  'once',
  'timeout',
  'agent_preset',
  'permission_preset',
  'workspace_path',
])

/** 用户覆盖文件允许出现的顶层字段（流程名 + 可选的入口与步骤差异）。 */
export const OVERRIDE_FIELDS = Object.freeze(['name', 'entry', 'steps'])

/** `max_runs` 缺省值。 */
export const DEFAULT_MAX_RUNS = 1

/** `once` 缺省值。 */
export const DEFAULT_ONCE = false

/** `timeout` 缺省值。 */
export const DEFAULT_TIMEOUT = '30m'

/** 超时单位换算到毫秒。 */
const TIMEOUT_UNITS = Object.freeze({ ms: 1, s: 1000, m: 60_000, h: 3_600_000 })

/**
 * @typedef {object} FlowError
 * @property {'system'|'user'} source 出错定义的来源：系统目录还是用户目录（覆盖或自建流程）
 * @property {string|null} file 出错文件绝对路径
 * @property {string|null} flow 出错的流程名（能确定时）
 * @property {string} rule 规则标识，例如 `name` / `chain` / `unknown-field`
 * @property {number|null} ruleNumber 对应十���规则中的编号（1..10），非规则本身的问题为 null
 * @property {string|null} path 出错位置，例如 `steps.review.timeout`
 * @property {string} message 人类可读的失败原因
 */

/**
 * @typedef {object} FlowStep
 * @property {string} [prompt] 内联提示词
 * @property {string} [prompt_file] 相对流程文件目录的提示词路径
 * @property {string} [resolvedPromptFile] `prompt_file` 解析后的绝对路径（派生值，非输入字段）
 * @property {string} on_pass 通过后的跳转目标（步骤名或 `done`）
 * @property {string|Record<string, string>} [on_fail] 失败后的跳转
 * @property {number} max_runs 该步骤最多运行次数（缺省 1）
 * @property {boolean} once 本轮次内该步已通过则跳过（缺省 false）
 * @property {string} timeout 单步超时时长（缺省 `30m`）
 * @property {string} [agent_preset] 该步骤使用的 agent 预设
 * @property {string} [permission_preset] 该步骤使用的权限预设
 * @property {string|null} [workspace_path] 该步骤使用的工作区路径，null 表示用默认工作区
 */

/**
 * @typedef {object} FlowSpec
 * @property {string} name 流程名
 * @property {string} entry 入口步骤名
 * @property {Record<string, FlowStep>} steps 步骤跳转表
 * @property {string|null} file 定义文件绝对路径
 * @property {'system'|'user'} source 生效定义来源（自建流程记为 `user`）
 * @property {string|null} overrideFile 生效的用户覆盖文件绝对路径（没有覆盖时为 null）
 * @property {string|null} baseDir 定义文件所在目录
 */

/**
 * 判断值是否是一个普通对象（排除 null 与数组）。
 *
 * @param {unknown} value - 待判断的值
 * @returns {boolean} true 表示是普通对象
 */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 判断路径是否指向流程目录之外。
 *
 * @param {string} base - 基准目录绝对路径
 * @param {string} target - 待检查的绝对路径
 * @returns {boolean} true 表示 target 不在 base 之内
 */
function isOutside(base, target) {
  return !(target === base || target.startsWith(base.endsWith(sep) ? base : base + sep))
}

/**
 * 判断路径是不是绝对路径（含 Windows 盘符与 UNC 写法）。
 *
 * @param {string} value - 待判断的路径
 * @returns {boolean} true 表示是绝对路径
 */
function isAbsolutePath(value) {
  return isAbsolute(value) || /^[a-zA-Z]:[\\/]/.test(value) || value.startsWith('\\\\')
}

/**
 * 判断路径里有没有 `..` 穿越段。
 *
 * @param {string} value - 待判断的路径
 * @returns {boolean} true 表示含穿越段
 */
function hasDotDotSegment(value) {
  return value.split(/[\\/]+/).includes('..')
}

/**
 * 把基准目录规范化成绝对路径（去掉尾部斜杠），便于做前缀比较。
 *
 * @param {string|null|undefined} baseDir - 原始基准目录
 * @returns {string|null} 规范化后的绝对路径；输入为空时返回 null
 */
function normalizeBaseDir(baseDir) {
  if (typeof baseDir !== 'string' || baseDir === '') return null
  return resolve(baseDir)
}

/**
 * 把超时字面量换算成毫秒。
 *
 * @param {string} value - 超时字面量
 * @returns {number|null} 毫秒数；字面量非法时返回 null
 */
function timeoutToMs(value) {
  const matched = /^(\d+)(ms|s|m|h)$/.exec(value)
  if (matched === null) return null
  return Number(matched[1]) * TIMEOUT_UNITS[matched[2]]
}

/**
 * 造一条结构化错误。
 *
 * @param {object} ctx - 校验上下文
 * @param {string} rule - 规则标识
 * @param {string} message - 人类可读原因
 * @param {{ ruleNumber?: number|null, path?: string|null }} [extra] - 附加字段
 * @returns {FlowError} 错误对象
 */
function makeError(ctx, rule, message, extra = {}) {
  return {
    source: ctx.source ?? 'system',
    file: ctx.file ?? null,
    flow: ctx.flow ?? null,
    rule,
    ruleNumber: extra.ruleNumber ?? null,
    path: extra.path ?? null,
    message,
  }
}

/**
 * 校验 `prompt_file`：必须是相对路径、不得穿越、必须存在、可读、非空。
 *
 * @param {unknown} raw - `prompt_file` 字段的原始值
 * @param {object} ctx - 校验上下文（含 `baseDir`）
 * @param {string} pathPrefix - 出错位置前缀
 * @param {FlowError[]} errors - 错误收集器
 * @returns {string|null} 解析后的绝对路径；不合法时返回 null
 */
function checkPromptFile(raw, ctx, pathPrefix, errors) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    errors.push(
      makeError(ctx, 'prompt-file', 'prompt_file 必须是非空字符串', {
        ruleNumber: 7,
        path: pathPrefix,
      }),
    )
    return null
  }
  const value = raw.trim()
  if (isAbsolutePath(value)) {
    errors.push(
      makeError(ctx, 'prompt-file', `prompt_file 必须是相对路径，不允许绝对路径：${value}`, {
        ruleNumber: 7,
        path: pathPrefix,
      }),
    )
    return null
  }
  if (hasDotDotSegment(value)) {
    errors.push(
      makeError(ctx, 'prompt-file', `prompt_file 不允许包含 ".." 路径穿越：${value}`, {
        ruleNumber: 7,
        path: pathPrefix,
      }),
    )
    return null
  }
  if (typeof ctx.baseDir !== 'string' || ctx.baseDir === '') {
    errors.push(
      makeError(ctx, 'prompt-file', `无法校验 prompt_file：缺少流程文件所在目录：${value}`, {
        ruleNumber: 7,
        path: pathPrefix,
      }),
    )
    return null
  }
  const full = resolve(ctx.baseDir, value)
  if (isOutside(ctx.baseDir, full)) {
    errors.push(
      makeError(ctx, 'prompt-file', `prompt_file 解析后逃出流程目录：${value}`, {
        ruleNumber: 7,
        path: pathPrefix,
      }),
    )
    return null
  }
  let stats
  try {
    stats = statSync(full)
  } catch {
    errors.push(
      makeError(ctx, 'prompt-file', `prompt_file 指向的文件不存在：${value}`, {
        ruleNumber: 7,
        path: pathPrefix,
      }),
    )
    return null
  }
  if (!stats.isFile()) {
    errors.push(
      makeError(ctx, 'prompt-file', `prompt_file 不是普通文件：${value}`, {
        ruleNumber: 7,
        path: pathPrefix,
      }),
    )
    return null
  }
  try {
    accessSync(full, fsConstants.R_OK)
  } catch {
    errors.push(
      makeError(ctx, 'prompt-file', `prompt_file 不可读：${value}`, {
        ruleNumber: 7,
        path: pathPrefix,
      }),
    )
    return null
  }
  // 符号链接逃逸：真实路径也必须留在流程目录内。
  try {
    const realFile = realpathSync(full)
    const realBase = realpathSync(ctx.baseDir)
    if (isOutside(realBase, realFile)) {
      errors.push(
        makeError(ctx, 'prompt-file', `prompt_file 通过符号链接逃出流程目录：${value}`, {
          ruleNumber: 7,
          path: pathPrefix,
        }),
      )
      return null
    }
  } catch {
    // realpath 失败时以 stat 的结果为准，不额外报错。
  }
  let text = ''
  try {
    text = readFileSync(full, 'utf8')
  } catch {
    errors.push(
      makeError(ctx, 'prompt-file', `prompt_file 无法读取：${value}`, {
        ruleNumber: 7,
        path: pathPrefix,
      }),
    )
    return null
  }
  if (stats.size === 0 || text.trim() === '') {
    errors.push(
      makeError(ctx, 'prompt-file', `prompt_file 内容为空：${value}`, {
        ruleNumber: 7,
        path: pathPrefix,
      }),
    )
    return null
  }
  return full
}

/**
 * 校验 `on_pass` 字段。
 *
 * @param {unknown} raw - 原始值
 * @param {Set<string>} universe - 合法目标集合（步骤名 ∪ `done`）
 * @param {object} ctx - 校验上下文
 * @param {string} pathPrefix - 出错位置前缀
 * @param {FlowError[]} errors - 错误收集器
 * @returns {string|null} 合法目标；不合法时返回 null
 */
function checkOnPass(raw, universe, ctx, pathPrefix, errors) {
  if (typeof raw !== 'string' || !universe.has(raw)) {
    errors.push(
      makeError(ctx, 'target', `on_pass 目标 ${JSON.stringify(raw)} 不存在（可用：${[...universe].join(', ')}）`, {
        ruleNumber: 3,
        path: pathPrefix,
      }),
    )
    return null
  }
  return raw
}

/**
 * 校验 `on_fail` 字段：字符串跳转，或按失败归因映射的对象。
 *
 * @param {unknown} raw - 原始值
 * @param {Set<string>} universe - 合法目标集合（步骤名 ∪ `done`）
 * @param {object} ctx - 校验上下文
 * @param {string} pathPrefix - 出错位置前缀
 * @param {FlowError[]} errors - 错误收集器
 * @returns {string|Record<string, string>|null} 规范化后的跳转表；不合法时返回 null
 */
function checkOnFail(raw, universe, ctx, pathPrefix, errors) {
  if (typeof raw === 'string') {
    if (!universe.has(raw)) {
      errors.push(
        makeError(ctx, 'target', `on_fail 目标 ${JSON.stringify(raw)} 不存在（可用：${[...universe].join(', ')}）`, {
          ruleNumber: 3,
          path: pathPrefix,
        }),
      )
      return null
    }
    return raw
  }
  if (!isPlainObject(raw)) {
    errors.push(
      makeError(ctx, 'on-fail', 'on_fail 必须是字符串，或按失败归因映射的对象', {
        ruleNumber: 8,
        path: pathPrefix,
      }),
    )
    return null
  }
  const keys = Object.keys(raw)
  if (keys.length === 0) {
    errors.push(
      makeError(ctx, 'on-fail', 'on_fail 对象不能为空：失败必须有去处', {
        ruleNumber: 8,
        path: pathPrefix,
      }),
    )
    return null
  }
  /** @type {Record<string, string>} */
  const table = {}
  for (const key of keys) {
    if (!FAILURE_KINDS.includes(key)) {
      errors.push(
        makeError(ctx, 'on-fail', `on_fail 的归因名 "${key}" 不在词表内（可用：${FAILURE_KINDS.join(', ')}）`, {
          ruleNumber: 8,
          path: `${pathPrefix}.${key}`,
        }),
      )
      continue
    }
    const target = raw[key]
    if (typeof target !== 'string' || !universe.has(target)) {
      errors.push(
        makeError(ctx, 'target', `on_fail["${key}"] 的目标 ${JSON.stringify(target)} 不存在（可用：${[...universe].join(', ')}）`, {
          ruleNumber: 3,
          path: `${pathPrefix}.${key}`,
        }),
      )
      continue
    }
    table[key] = target
  }
  return table
}

/**
 * 校验 `max_runs` 字段。
 *
 * @param {unknown} raw - 原始值
 * @param {object} ctx - 校验上下文
 * @param {string} pathPrefix - 出错位置前缀
 * @param {FlowError[]} errors - 错误收集器
 * @returns {number|null} 合法值；不合法时返回 null
 */
function checkMaxRuns(raw, ctx, pathPrefix, errors) {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1) {
    errors.push(
      makeError(ctx, 'max-runs', `max_runs 必须是 ≥ 1 的正整数，实际 ${JSON.stringify(raw)}`, {
        ruleNumber: 5,
        path: pathPrefix,
      }),
    )
    return null
  }
  return raw
}

/**
 * 校验 `once` 字段。
 *
 * @param {unknown} raw - 原始值
 * @param {object} ctx - 校验上下文
 * @param {string} pathPrefix - 出错位置前缀
 * @param {FlowError[]} errors - 错误收集器
 * @returns {boolean|null} 合法值；不合法时返回 null
 */
function checkOnce(raw, ctx, pathPrefix, errors) {
  if (typeof raw !== 'boolean') {
    errors.push(
      makeError(ctx, 'once', `once 必须是布尔值，实际 ${JSON.stringify(raw)}`, {
        ruleNumber: 5,
        path: pathPrefix,
      }),
    )
    return null
  }
  return raw
}

/**
 * 校验 `timeout` 字段。
 *
 * @param {unknown} raw - 原始值
 * @param {object} ctx - 校验上下文
 * @param {string} pathPrefix - 出错位置前缀
 * @param {FlowError[]} errors - 错误收集器
 * @returns {string|null} 合法值；不合法时返回 null
 */
function checkTimeout(raw, ctx, pathPrefix, errors) {
  if (typeof raw !== 'string' || timeoutToMs(raw) === null) {
    errors.push(
      makeError(ctx, 'timeout', `timeout 必须匹配 ${TIMEOUT_PATTERN.source}，实际 ${JSON.stringify(raw)}`, {
        ruleNumber: 6,
        path: pathPrefix,
      }),
    )
    return null
  }
  if (timeoutToMs(raw) <= 0) {
    errors.push(
      makeError(ctx, 'timeout', `timeout 必须是正时长，实际 ${JSON.stringify(raw)}`, {
        ruleNumber: 6,
        path: pathPrefix,
      }),
    )
    return null
  }
  return raw
}

/**
 * 校验一个「非空字符串」字段（预设名之类）。
 *
 * @param {unknown} raw - 原始值
 * @param {string} field - 字段名
 * @param {object} ctx - 校验上下文
 * @param {string} pathPrefix - 出错位置前缀
 * @param {FlowError[]} errors - 错误收集器
 * @returns {string|null} 合法值；不合法时返回 null
 */
function checkNonEmptyString(raw, field, ctx, pathPrefix, errors) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    errors.push(
      makeError(ctx, 'preset', `${field} 必须是非空字符串，实际 ${JSON.stringify(raw)}`, {
        path: pathPrefix,
      }),
    )
    return null
  }
  return raw.trim()
}

/**
 * 校验 `workspace_path` 字段。
 *
 * @param {unknown} raw - 原始值
 * @param {object} ctx - 校验上下文
 * @param {string} pathPrefix - 出错位置前缀
 * @param {FlowError[]} errors - 错误收集器
 * @returns {string|null|undefined} 合法值；不合法时返回 undefined
 */
function checkWorkspacePath(raw, ctx, pathPrefix, errors) {
  if (raw === null) return null
  if (typeof raw !== 'string' || raw.trim() === '') {
    errors.push(
      makeError(ctx, 'workspace-path', `workspace_path 必须是字符串或 null，实际 ${JSON.stringify(raw)}`, {
        path: pathPrefix,
      }),
    )
    return undefined
  }
  return raw.trim()
}

/**
 * 校验一个步骤的字段集合，产出规范化步骤。
 *
 * 规范化 = 填上缺省值（`max_runs` / `once` / `timeout`）+ 把 `prompt_file` 解析成绝对路径。
 *
 * @param {Record<string, unknown>} raw - 步骤原始字段
 * @param {object} ctx - 校验上下文
 * @param {Set<string>} universe - 合法目标集合（步骤名 ∪ `done`）
 * @param {string} pathPrefix - 出错位置前缀
 * @param {FlowError[]} errors - 错误收集器
 * @returns {FlowStep} 规范化步骤（即使有错也会返回可拼的部分）
 */
function normalizeStep(raw, ctx, universe, pathPrefix, errors) {
  /** @type {FlowStep} */
  const step = {}

  for (const key of Object.keys(raw)) {
    if (!STEP_FIELDS.includes(key)) {
      errors.push(
        makeError(ctx, 'unknown-field', `步骤字段 "${key}" 不在封闭字段集内（可用：${STEP_FIELDS.join(', ')}）`, {
          ruleNumber: 10,
          path: `${pathPrefix}.${key}`,
        }),
      )
    }
  }

  const hasPrompt = Object.hasOwn(raw, 'prompt')
  const hasPromptFile = Object.hasOwn(raw, 'prompt_file')
  if (hasPrompt && hasPromptFile) {
    errors.push(
      makeError(ctx, 'prompt', '步骤同时声明 prompt 与 prompt_file：必须恰好一个', {
        ruleNumber: 7,
        path: pathPrefix,
      }),
    )
  } else if (!hasPrompt && !hasPromptFile) {
    errors.push(
      makeError(ctx, 'prompt', '步骤缺少提示词：prompt 与 prompt_file 必须恰好一个', {
        ruleNumber: 7,
        path: pathPrefix,
      }),
    )
  }
  if (hasPrompt) {
    if (typeof raw.prompt !== 'string' || raw.prompt.trim() === '') {
      errors.push(
        makeError(ctx, 'prompt', `prompt 必须是非空字符串，实际 ${JSON.stringify(raw.prompt)}`, {
          ruleNumber: 7,
          path: `${pathPrefix}.prompt`,
        }),
      )
    } else {
      step.prompt = raw.prompt
    }
  }
  if (hasPromptFile) {
    const resolved = checkPromptFile(raw.prompt_file, ctx, `${pathPrefix}.prompt_file`, errors)
    if (resolved !== null) {
      step.prompt_file = String(raw.prompt_file).trim()
      step.resolvedPromptFile = resolved
    }
  }

  if (!Object.hasOwn(raw, 'on_pass')) {
    errors.push(
      makeError(ctx, 'on-pass-missing', '步骤必须声明 on_pass', {
        ruleNumber: 4,
        path: `${pathPrefix}.on_pass`,
      }),
    )
  } else {
    const target = checkOnPass(raw.on_pass, universe, ctx, `${pathPrefix}.on_pass`, errors)
    if (target !== null) step.on_pass = target
  }

  if (Object.hasOwn(raw, 'on_fail')) {
    const table = checkOnFail(raw.on_fail, universe, ctx, `${pathPrefix}.on_fail`, errors)
    if (table !== null) step.on_fail = table
  }

  if (Object.hasOwn(raw, 'max_runs')) {
    const value = checkMaxRuns(raw.max_runs, ctx, `${pathPrefix}.max_runs`, errors)
    step.max_runs = value ?? DEFAULT_MAX_RUNS
  } else {
    step.max_runs = DEFAULT_MAX_RUNS
  }

  if (Object.hasOwn(raw, 'once')) {
    const value = checkOnce(raw.once, ctx, `${pathPrefix}.once`, errors)
    step.once = value ?? DEFAULT_ONCE
  } else {
    step.once = DEFAULT_ONCE
  }

  if (Object.hasOwn(raw, 'timeout')) {
    const value = checkTimeout(raw.timeout, ctx, `${pathPrefix}.timeout`, errors)
    step.timeout = value ?? DEFAULT_TIMEOUT
  } else {
    step.timeout = DEFAULT_TIMEOUT
  }

  if (Object.hasOwn(raw, 'agent_preset')) {
    const value = checkNonEmptyString(raw.agent_preset, 'agent_preset', ctx, `${pathPrefix}.agent_preset`, errors)
    if (value !== null) step.agent_preset = value
  }

  if (Object.hasOwn(raw, 'permission_preset')) {
    const value = checkNonEmptyString(
      raw.permission_preset,
      'permission_preset',
      ctx,
      `${pathPrefix}.permission_preset`,
      errors,
    )
    if (value !== null) step.permission_preset = value
  }

  if (Object.hasOwn(raw, 'workspace_path')) {
    const value = checkWorkspacePath(raw.workspace_path, ctx, `${pathPrefix}.workspace_path`, errors)
    if (value !== undefined) step.workspace_path = value
  }

  return step
}

/**
 * 找出跳转图里的环。
 *
 * 跳转图的边 = `on_pass` + `on_fail`（对象形式取全部归因分支）。
 * 只从 `entry` 出发不够：一条 `on_fail` 分支回到前面的步骤同样会自转，
 * 所以这里从**每个步骤**出发找环。
 *
 * 有界 = 环上至少一个步骤的 `max_runs > 1`，即这个回环有显式的重试预算兜底。
 *
 * @param {Record<string, FlowStep>} steps - 规范化步骤表
 * @returns {string[][]} 发现的环（每个环是一个步骤名数组）
 */
function findCycles(steps) {
  /** @type {string[][]} */
  const cycles = []
  const reported = new Set()

  /**
   * 从一个起点出发做深度优先遍历，收集环。
   *
   * @param {string} start - 起点步骤名
   * @returns {void}
   */
  const walk = (start) => {
    /** @type {string[]} */
    const path = []
    const onPath = new Set()

    /**
     * 深度优先访问一个步骤。
     *
     * @param {string} current - 当前步骤名
     * @returns {void}
     */
    const visit = (current) => {
      if (current === DONE) return
      const step = steps[current]
      if (step === undefined) return
      if (onPath.has(current)) {
        const cycle = path.slice(path.indexOf(current))
        const key = [...cycle].sort().join('|')
        if (!reported.has(key)) {
          reported.add(key)
          cycles.push(cycle)
        }
        return
      }
      onPath.add(current)
      path.push(current)
      if (typeof step.on_pass === 'string') visit(step.on_pass)
      if (typeof step.on_fail === 'string') visit(step.on_fail)
      if (isPlainObject(step.on_fail)) {
        for (const target of Object.values(step.on_fail)) {
          if (typeof target === 'string') visit(target)
        }
      }
      path.pop()
      onPath.delete(current)
    }

    visit(start)
  }

  for (const stepName of Object.keys(steps)) walk(stepName)
  return cycles
}

/**
 * 校验跳转图：不允许无预算的回环，且入口沿 `on_pass` 必须能走到 `done`。
 *
 * @param {Record<string, FlowStep>} steps - 规范化步骤表
 * @param {string} entry - 入口步骤名
 * @param {object} ctx - 校验上下文
 * @param {boolean} allowBoundedCycles - 是否允许被 `max_runs` 约束的有界环
 * @param {FlowError[]} errors - 错误收集器
 * @returns {void}
 */
function checkChain(steps, entry, ctx, allowBoundedCycles, errors) {
  if (typeof entry !== 'string' || !Object.hasOwn(steps, entry)) return

  for (const cycle of findCycles(steps)) {
    const bounded = cycle.some((name) => (steps[name]?.max_runs ?? DEFAULT_MAX_RUNS) > 1)
    if (bounded && allowBoundedCycles) continue
    const reason = bounded
      ? '严格模式不允许任何回环'
      : '环上所有步骤的 max_runs 都是 1（缺省值），这个回环没有显式的重试预算'
    errors.push(
      makeError(ctx, 'chain-cycle', `步骤跳转存在无界环：${cycle.join(' -> ')} -> ${cycle[0]}（${reason}）`, {
        ruleNumber: 4,
        path: `steps.${cycle[0]}.on_pass`,
      }),
    )
  }

  // 入口沿 on_pass 必须走到底：要么抵达 done，要么进入上面的有界环。
  /** @type {Set<string>} */
  const visited = new Set()
  let current = entry
  while (current !== DONE) {
    if (visited.has(current)) return // 进入环，已在上面判定过
    visited.add(current)
    const step = steps[current]
    if (step === undefined) {
      errors.push(
        makeError(ctx, 'chain-unreachable', `entry 沿 on_pass 无法抵达 "${DONE}"：步骤 "${current}" 不存在`, {
          ruleNumber: 4,
          path: `steps.${current}`,
        }),
      )
      return
    }
    if (typeof step.on_pass !== 'string') {
      errors.push(
        makeError(ctx, 'chain-unreachable', `entry 沿 on_pass 无法抵达 "${DONE}"：步骤 "${current}" 缺少 on_pass`, {
          ruleNumber: 4,
          path: `steps.${current}.on_pass`,
        }),
      )
      return
    }
    current = step.on_pass
  }
}

/**
 * 校验一份流程定义。
 *
 * @param {unknown} raw - 流程定义的原始值（一般是 `JSON.parse` 的结果）
 * @param {object} [options] - 校验选项
 * @param {'system'|'user'} [options.source='system'] - 定义来源
 * @param {string|null} [options.file=null] - 定义文件绝对路径（用于校验 name 与文件名一致）
 * @param {string|null} [options.baseDir=null] - `prompt_file` 的解析基准目录
 * @param {boolean} [options.allowBoundedCycles=true] - 是否允许被 `max_runs` 约束的有界环
 * @returns {{ ok: boolean, spec: FlowSpec|null, errors: FlowError[] }} 校验结果
 */
export function validateFlowSpec(raw, options = {}) {
  /** @type {FlowError[]} */
  const errors = []
  /** @type {object} */
  const ctx = {
    source: options.source ?? 'system',
    file: options.file ?? null,
    flow: null,
    baseDir: normalizeBaseDir(options.baseDir ?? (options.file ? dirname(options.file) : null)),
  }
  const allowBoundedCycles = options.allowBoundedCycles ?? true

  if (!isPlainObject(raw)) {
    errors.push(makeError(ctx, 'shape', '流程定义必须是 JSON 对象'))
    return { ok: false, spec: null, errors }
  }

  for (const key of Object.keys(raw)) {
    if (!FLOW_FIELDS.includes(key)) {
      errors.push(
        makeError(ctx, 'unknown-field', `顶层字段 "${key}" 不在封闭字段集内（可用：${FLOW_FIELDS.join(', ')}）`, {
          ruleNumber: 10,
          path: key,
        }),
      )
    }
  }

  // 规则 1：流程名。
  const name = raw.name
  if (typeof name !== 'string' || !FLOW_NAME_PATTERN.test(name)) {
    errors.push(
      makeError(ctx, 'name', `流程名必须匹配 ${FLOW_NAME_PATTERN.source}，实际 ${JSON.stringify(name)}`, {
        ruleNumber: 1,
        path: 'name',
      }),
    )
  } else {
    ctx.flow = name
    if (typeof ctx.file === 'string') {
      const base = basename(ctx.file, '.json')
      if (base !== name) {
        errors.push(
          makeError(ctx, 'name', `流程名 "${name}" 与文件名 "${base}" 不一致`, {
            ruleNumber: 1,
            path: 'name',
          }),
        )
      }
    }
  }

  const steps = raw.steps
  if (!isPlainObject(steps)) {
    errors.push(
      makeError(ctx, 'steps', 'steps 必须是对象', {
        ruleNumber: 2,
        path: 'steps',
      }),
    )
    return { ok: false, spec: null, errors }
  }
  const stepNames = Object.keys(steps)
  if (stepNames.length === 0) {
    errors.push(
      makeError(ctx, 'steps', 'steps 不能为空', {
        ruleNumber: 2,
        path: 'steps',
      }),
    )
  }

  // 规则 9：步骤名。
  for (const stepName of stepNames) {
    if (!STEP_NAME_PATTERN.test(stepName)) {
      errors.push(
        makeError(ctx, 'step-name', `步骤名 "${stepName}" 必须匹配 ${STEP_NAME_PATTERN.source}`, {
          ruleNumber: 9,
          path: `steps.${stepName}`,
        }),
      )
    }
  }

  // 规则 2：入口。
  const entry = raw.entry
  if (typeof entry !== 'string' || !Object.hasOwn(steps, entry)) {
    errors.push(
      makeError(ctx, 'entry', `entry 必须是 steps 里存在的步骤名，实际 ${JSON.stringify(entry)}`, {
        ruleNumber: 2,
        path: 'entry',
      }),
    )
  }

  const universe = new Set([...stepNames, DONE])
  /** @type {Record<string, FlowStep>} */
  const normalized = {}
  for (const stepName of stepNames) {
    const rawStep = steps[stepName]
    if (!isPlainObject(rawStep)) {
      errors.push(
        makeError(ctx, 'shape', `步骤 "${stepName}" 必须是对象`, {
          path: `steps.${stepName}`,
        }),
      )
      continue
    }
    normalized[stepName] = normalizeStep(rawStep, ctx, universe, `steps.${stepName}`, errors)
  }

  // 规则 4：跳转链。
  checkChain(normalized, entry, ctx, allowBoundedCycles, errors)

  if (errors.length > 0) return { ok: false, spec: null, errors }

  /** @type {FlowSpec} */
  const spec = {
    name: String(name),
    entry: String(entry),
    steps: normalized,
    file: ctx.file,
    source: ctx.source ?? 'system',
    overrideFile: null,
    baseDir: ctx.baseDir ?? null,
  }
  return { ok: true, spec, errors }
}

/**
 * 校验用户覆盖文件里的一个步骤差异。
 *
 * 覆盖只写差异字段，因此**不**要求提示词成对出现：只校验覆盖里实际写了的字段。
 *
 * @param {Record<string, unknown>} patch - 步骤差异字段
 * @param {object} ctx - 校验上下文
 * @param {Set<string>} universe - 合法目标集合（系统步骤名 ∪ `done`）
 * @param {string} pathPrefix - 出错位置前缀
 * @param {FlowError[]} errors - 错误收集器
 * @returns {FlowStep} 规范化后的差异字段（只含写了的字段）
 */
function normalizePatch(patch, ctx, universe, pathPrefix, errors) {
  /** @type {FlowStep} */
  const result = {}

  for (const key of Object.keys(patch)) {
    if (!STEP_FIELDS.includes(key)) {
      errors.push(
        makeError(ctx, 'unknown-field', `步骤覆盖字段 "${key}" 不在封闭字段集内（可用：${STEP_FIELDS.join(', ')}）`, {
          ruleNumber: 10,
          path: `${pathPrefix}.${key}`,
        }),
      )
    }
  }

  if (Object.hasOwn(patch, 'prompt') && Object.hasOwn(patch, 'prompt_file')) {
    errors.push(
      makeError(ctx, 'prompt', '步骤覆盖同时声明 prompt 与 prompt_file：必须恰好一个', {
        ruleNumber: 7,
        path: pathPrefix,
      }),
    )
  }
  if (Object.hasOwn(patch, 'prompt')) {
    if (typeof patch.prompt !== 'string' || patch.prompt.trim() === '') {
      errors.push(
        makeError(ctx, 'prompt', `prompt 必须是非空字符串，实际 ${JSON.stringify(patch.prompt)}`, {
          ruleNumber: 7,
          path: `${pathPrefix}.prompt`,
        }),
      )
    } else {
      result.prompt = patch.prompt
    }
  }
  if (Object.hasOwn(patch, 'prompt_file')) {
    const resolved = checkPromptFile(patch.prompt_file, ctx, `${pathPrefix}.prompt_file`, errors)
    if (resolved !== null) {
      result.prompt_file = String(patch.prompt_file).trim()
      result.resolvedPromptFile = resolved
    }
  }
  if (Object.hasOwn(patch, 'on_pass')) {
    const target = checkOnPass(patch.on_pass, universe, ctx, `${pathPrefix}.on_pass`, errors)
    if (target !== null) result.on_pass = target
  }
  if (Object.hasOwn(patch, 'on_fail')) {
    const table = checkOnFail(patch.on_fail, universe, ctx, `${pathPrefix}.on_fail`, errors)
    if (table !== null) result.on_fail = table
  }
  if (Object.hasOwn(patch, 'max_runs')) {
    const value = checkMaxRuns(patch.max_runs, ctx, `${pathPrefix}.max_runs`, errors)
    if (value !== null) result.max_runs = value
  }
  if (Object.hasOwn(patch, 'once')) {
    const value = checkOnce(patch.once, ctx, `${pathPrefix}.once`, errors)
    if (value !== null) result.once = value
  }
  if (Object.hasOwn(patch, 'timeout')) {
    const value = checkTimeout(patch.timeout, ctx, `${pathPrefix}.timeout`, errors)
    if (value !== null) result.timeout = value
  }
  if (Object.hasOwn(patch, 'agent_preset')) {
    const value = checkNonEmptyString(patch.agent_preset, 'agent_preset', ctx, `${pathPrefix}.agent_preset`, errors)
    if (value !== null) result.agent_preset = value
  }
  if (Object.hasOwn(patch, 'permission_preset')) {
    const value = checkNonEmptyString(
      patch.permission_preset,
      'permission_preset',
      ctx,
      `${pathPrefix}.permission_preset`,
      errors,
    )
    if (value !== null) result.permission_preset = value
  }
  if (Object.hasOwn(patch, 'workspace_path')) {
    const value = checkWorkspacePath(patch.workspace_path, ctx, `${pathPrefix}.workspace_path`, errors)
    if (value !== undefined) result.workspace_path = value
  }

  return result
}

/**
 * 把一份用户覆盖叠加到已通过校验的系统流程上。
 *
 * 覆盖语义（定稿）：
 *
 * - 覆盖文件结构：`{ "name": "<流程名>", "entry": "<步骤名>"?, "steps": { "<步骤名>": { "<字段>": value } } }`。
 * - `name` 可省略，省略时按文件名（去 `.json`）取；写出来时必须与文件名一致，
 *   且必须与被覆盖的系统流程同名——**不允许改流程名**。
 * - `steps` 里出现的步骤必须已在系统流程中存在——**不允许新增步骤**。
 * - 覆盖里写出的字段逐个按封闭字段集校验；与系统值相同的字段是允许的（等价于没改）。
 * - `prompt` 与 `prompt_file` 互斥：覆盖里写了 `prompt` 就丢掉系统的 `prompt_file`，
 *   反之亦然；两者不能同时出现在同一份覆盖里。
 * - `on_fail` 两边都是归因映射对象时按归因逐项合并（只写要改的那几项）；
 *   否则整字段替换。
 * - 叠加后的生效定义会**重新走一遍全部十条规则**；不通过就整条流程拒绝启动。
 * - 任何情况下都**不会回写系统文件**。
 *
 * @param {FlowSpec} systemSpec - 已通过校验的系统流程
 * @param {unknown} overrideRaw - 覆盖文件的原始值
 * @param {object} [options] - 校验选项
 * @param {'system'|'user'} [options.source='user'] - 覆盖文件来源
 * @param {string|null} [options.file=null] - 覆盖文件绝对路径
 * @param {string|null} [options.baseDir=null] - 覆盖文件所在目录（`prompt_file` 的解析基准）
 * @param {boolean} [options.allowBoundedCycles=true] - 是否允许被 `max_runs` 约束的有界环
 * @returns {{ ok: boolean, spec: FlowSpec|null, errors: FlowError[] }} 叠加结果
 */
export function applyFlowOverride(systemSpec, overrideRaw, options = {}) {
  /** @type {FlowError[]} */
  const errors = []
  /** @type {object} */
  const ctx = {
    source: options.source ?? 'user',
    file: options.file ?? null,
    flow: systemSpec?.name ?? null,
    baseDir: normalizeBaseDir(options.baseDir ?? (options.file ? dirname(options.file) : null)),
  }
  const allowBoundedCycles = options.allowBoundedCycles ?? true

  if (!isPlainObject(overrideRaw)) {
    errors.push(makeError(ctx, 'shape', '覆盖文件必须是 JSON 对象'))
    return { ok: false, spec: null, errors }
  }

  for (const key of Object.keys(overrideRaw)) {
    if (!OVERRIDE_FIELDS.includes(key)) {
      errors.push(
        makeError(ctx, 'unknown-field', `覆盖文件的顶层字段 "${key}" 不被允许（可用：${OVERRIDE_FIELDS.join(', ')}）`, {
          ruleNumber: 10,
          path: key,
        }),
      )
    }
  }

  // 流程名：写出来时必须与文件名一致、且与被覆盖的流程同名。
  if (Object.hasOwn(overrideRaw, 'name')) {
    const overrideName = overrideRaw.name
    if (typeof overrideName !== 'string' || !FLOW_NAME_PATTERN.test(overrideName)) {
      errors.push(
        makeError(ctx, 'name', `覆盖文件的 name 必须匹配 ${FLOW_NAME_PATTERN.source}，实际 ${JSON.stringify(overrideName)}`, {
          ruleNumber: 1,
          path: 'name',
        }),
      )
    } else {
      ctx.flow = overrideName
      if (typeof ctx.file === 'string') {
        const base = basename(ctx.file, '.json')
        if (base !== overrideName) {
          errors.push(
            makeError(ctx, 'name', `覆盖文件的 name "${overrideName}" 与文件名 "${base}" 不一致`, {
              ruleNumber: 1,
              path: 'name',
            }),
          )
        }
      }
      if (overrideName !== systemSpec.name) {
        errors.push(
          makeError(ctx, 'override-unknown-flow', `覆盖文件指向的流程 "${overrideName}" 与被覆盖的流程 "${systemSpec.name}" 不一致`, {
            path: 'name',
          }),
        )
      }
    }
  } else if (typeof ctx.file === 'string') {
    const base = basename(ctx.file, '.json')
    if (!FLOW_NAME_PATTERN.test(base)) {
      errors.push(
        makeError(ctx, 'name', `覆盖文件名 "${base}" 必须匹配 ${FLOW_NAME_PATTERN.source}`, {
          ruleNumber: 1,
          path: 'file',
        }),
      )
    }
  }

  const universe = new Set([...Object.keys(systemSpec.steps), DONE])
  /** @type {Record<string, FlowStep>} */
  const patches = {}
  const overrideSteps = overrideRaw.steps
  if (overrideSteps !== undefined) {
    if (!isPlainObject(overrideSteps)) {
      errors.push(
        makeError(ctx, 'shape', '覆盖文件的 steps 必须是对象', {
          path: 'steps',
        }),
      )
    } else {
      for (const [stepName, patch] of Object.entries(overrideSteps)) {
        if (!Object.hasOwn(systemSpec.steps, stepName)) {
          errors.push(
            makeError(ctx, 'override-unknown-step', `覆盖指向未知步骤 "${stepName}"：该流程没有这个步骤`, {
              path: `steps.${stepName}`,
            }),
          )
          continue
        }
        if (!isPlainObject(patch)) {
          errors.push(
            makeError(ctx, 'shape', `步骤覆盖 "${stepName}" 必须是对象`, {
              path: `steps.${stepName}`,
            }),
          )
          continue
        }
        patches[stepName] = normalizePatch(patch, ctx, universe, `steps.${stepName}`, errors)
      }
    }
  }

  // 合成生效定义：系统值 + 差异覆盖。
  /** @type {Record<string, FlowStep>} */
  const steps = {}
  for (const [stepName, systemStep] of Object.entries(systemSpec.steps)) {
    const patch = patches[stepName]
    if (patch === undefined) {
      steps[stepName] = { ...systemStep }
      continue
    }
    const merged = { ...systemStep }
    for (const [field, value] of Object.entries(patch)) {
      if (field === 'on_fail' && isPlainObject(value) && isPlainObject(systemStep.on_fail)) {
        merged.on_fail = { ...systemStep.on_fail, ...value }
        continue
      }
      merged[field] = value
      if (field === 'prompt') {
        delete merged.prompt_file
        delete merged.resolvedPromptFile
      }
      if (field === 'prompt_file') {
        delete merged.prompt
      }
    }
    steps[stepName] = merged
  }

  // 入口覆盖。
  let entry = systemSpec.entry
  if (Object.hasOwn(overrideRaw, 'entry')) {
    const overrideEntry = overrideRaw.entry
    if (typeof overrideEntry !== 'string' || !Object.hasOwn(steps, overrideEntry)) {
      errors.push(
        makeError(ctx, 'entry', `覆盖的 entry 必须是该流程里存在的步骤名，实际 ${JSON.stringify(overrideEntry)}`, {
          ruleNumber: 2,
          path: 'entry',
        }),
      )
    } else {
      entry = overrideEntry
    }
  }

  // 叠加后的生效定义必须**重新走一遍全部十条规则**。
  // 只查跳转链是不够的：覆盖可能把某个步骤的提示词改成非法值，
  // 也可能把主线改成一个没有终止条件的环。
  const revalidated = revalidateMerged(steps, entry, ctx, allowBoundedCycles, errors)
  if (revalidated === null) return { ok: false, spec: null, errors }

  /** @type {FlowSpec} */
  const spec = {
    name: systemSpec.name,
    entry,
    steps: revalidated,
    file: systemSpec.file,
    source: ctx.source ?? 'user',
    overrideFile: ctx.file,
    baseDir: systemSpec.baseDir,
  }
  return { ok: true, spec, errors }
}

/**
 * 把合成后的生效定义重新过一遍全部十条规则。
 *
 * 复用的都是同一套校验函数，所以「系统流程怎么被校验的，覆盖后就怎么被校验」。
 * 每个步骤的 `prompt_file` 按**它自己的来源**解析：
 * 被覆盖改过的步骤用覆盖文件的目录（覆盖文件里的 `prompt_file` 相对覆盖文件解析），
 * 没被覆盖的步骤沿用系统流程目录（系统值已经解析过一次，不重复读盘）。
 *
 * @param {Record<string, FlowStep>} steps - 合成后的步骤表
 * @param {string} entry - 合成后的入口
 * @param {object} ctx - 校验上下文
 * @param {boolean} allowBoundedCycles - 是否允许被 `max_runs` 约束的有界环
 * @param {FlowError[]} errors - 错误收集器
 * @returns {Record<string, FlowStep>|null} 复验通过的步骤表；不通过时返回 null
 */
function revalidateMerged(steps, entry, ctx, allowBoundedCycles, errors) {
  const stepNames = Object.keys(steps)
  const universe = new Set([...stepNames, DONE])

  /** @type {Record<string, FlowStep>} */
  const checked = {}
  for (const stepName of stepNames) {
    const rebuilt = { ...steps[stepName] }

    // 提示词二选一：合成结果里 prompt 与 prompt_file 不能同时存在。
    if (rebuilt.prompt !== undefined && rebuilt.prompt_file !== undefined) {
      errors.push(
        makeError(ctx, 'prompt', '步骤同时声明 prompt 与 prompt_file：必须恰好一个', {
          ruleNumber: 7,
          path: `steps.${stepName}`,
        }),
      )
    }
    if (rebuilt.prompt === undefined && rebuilt.prompt_file === undefined) {
      errors.push(
        makeError(ctx, 'prompt', '步骤缺少提示词：prompt 与 prompt_file 必须恰好一个', {
          ruleNumber: 7,
          path: `steps.${stepName}`,
        }),
      )
    }
    // 提示词文件必须已经解析成一个真实文件：
    // 系统值在系统流程加载时解析过，覆盖值在覆盖校验时解析过，
    // 这里只确认合成结果没有把解析结果丢掉。
    if (rebuilt.prompt_file !== undefined && typeof rebuilt.resolvedPromptFile !== 'string') {
      errors.push(
        makeError(ctx, 'prompt-file', `步骤的 prompt_file 没有解析出有效文件：${rebuilt.prompt_file}`, {
          ruleNumber: 7,
          path: `steps.${stepName}.prompt_file`,
        }),
      )
    }

    // 目标必须落在当前步骤表里。
    if (typeof rebuilt.on_pass !== 'string' || !universe.has(rebuilt.on_pass)) {
      errors.push(
        makeError(ctx, 'target', `on_pass 目标 ${JSON.stringify(rebuilt.on_pass)} 不存在（可用：${[...universe].join(', ')}）`, {
          ruleNumber: 3,
          path: `steps.${stepName}.on_pass`,
        }),
      )
    }
    if (rebuilt.on_fail !== undefined) {
      const targets = typeof rebuilt.on_fail === 'string' ? [rebuilt.on_fail] : Object.values(rebuilt.on_fail)
      for (const target of targets) {
        if (typeof target !== 'string' || !universe.has(target)) {
          errors.push(
            makeError(ctx, 'target', `on_fail 目标 ${JSON.stringify(target)} 不存在（可用：${[...universe].join(', ')}）`, {
              ruleNumber: 3,
              path: `steps.${stepName}.on_fail`,
            }),
          )
        }
      }
    }
    // 归因词表。
    if (isPlainObject(rebuilt.on_fail)) {
      for (const key of Object.keys(rebuilt.on_fail)) {
        if (!FAILURE_KINDS.includes(key)) {
          errors.push(
            makeError(ctx, 'on-fail', `on_fail 的归因名 "${key}" 不在词表内（可用：${FAILURE_KINDS.join(', ')}）`, {
              ruleNumber: 8,
              path: `steps.${stepName}.on_fail.${key}`,
            }),
          )
        }
      }
    }
    // 运行预算与时长。
    if (!Number.isInteger(rebuilt.max_runs) || rebuilt.max_runs < 1) {
      errors.push(
        makeError(ctx, 'max-runs', `max_runs 必须是 ≥ 1 的正整数，实际 ${JSON.stringify(rebuilt.max_runs)}`, {
          ruleNumber: 5,
          path: `steps.${stepName}.max_runs`,
        }),
      )
    }
    if (typeof rebuilt.once !== 'boolean') {
      errors.push(
        makeError(ctx, 'once', `once 必须是布尔值，实际 ${JSON.stringify(rebuilt.once)}`, {
          ruleNumber: 5,
          path: `steps.${stepName}.once`,
        }),
      )
    }
    if (typeof rebuilt.timeout !== 'string' || timeoutToMs(rebuilt.timeout) === null || timeoutToMs(rebuilt.timeout) <= 0) {
      errors.push(
        makeError(ctx, 'timeout', `timeout 必须匹配 ${TIMEOUT_PATTERN.source}，实际 ${JSON.stringify(rebuilt.timeout)}`, {
          ruleNumber: 6,
          path: `steps.${stepName}.timeout`,
        }),
      )
    }
    // 预设与工作区。
    if (rebuilt.agent_preset !== undefined && (typeof rebuilt.agent_preset !== 'string' || rebuilt.agent_preset.trim() === '')) {
      errors.push(
        makeError(ctx, 'preset', `agent_preset 必须是非空字符串，实际 ${JSON.stringify(rebuilt.agent_preset)}`, {
          path: `steps.${stepName}.agent_preset`,
        }),
      )
    }
    if (
      rebuilt.permission_preset !== undefined &&
      (typeof rebuilt.permission_preset !== 'string' || rebuilt.permission_preset.trim() === '')
    ) {
      errors.push(
        makeError(ctx, 'preset', `permission_preset 必须是非空字符串，实际 ${JSON.stringify(rebuilt.permission_preset)}`, {
          path: `steps.${stepName}.permission_preset`,
        }),
      )
    }
    if (
      rebuilt.workspace_path !== undefined &&
      rebuilt.workspace_path !== null &&
      (typeof rebuilt.workspace_path !== 'string' || rebuilt.workspace_path.trim() === '')
    ) {
      errors.push(
        makeError(ctx, 'workspace-path', `workspace_path 必须是字符串或 null，实际 ${JSON.stringify(rebuilt.workspace_path)}`, {
          path: `steps.${stepName}.workspace_path`,
        }),
      )
    }
    checked[stepName] = rebuilt
  }

  // 跳转链：覆盖可能把主线改成一个没有终止条件的环。
  checkChain(checked, entry, ctx, allowBoundedCycles, errors)

  return errors.length > 0 ? null : checked
}

/**
 * 列出目录下的流程定义文件（只取顶层 `.json`，子目录留给提示词文件）。
 *
 * @param {string} dir - 目录绝对路径
 * @returns {{ files: string[], error: Error|null }} 文件列表与读取错误
 */
function listFlowFiles(dir) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch (error) {
    return { files: [], error: error instanceof Error ? error : new Error(String(error)) }
  }
  const files = entries
    .filter((entry) => (entry.isFile() || entry.isSymbolicLink()) && entry.name.endsWith('.json'))
    .map((entry) => join(dir, entry.name))
    .sort()
  return { files, error: null }
}

/**
 * 读取并解析一个 JSON 文件。
 *
 * @param {string} file - 文件绝对路径
 * @param {'system'|'user'} source - 文件来源
 * @param {FlowError[]} errors - 错误收集器
 * @returns {unknown|null} 解析结果；解析失败时返回 null
 */
function readJsonFile(file, source, errors) {
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    errors.push({
      source,
      file,
      flow: null,
      rule: 'read',
      ruleNumber: null,
      path: null,
      message: `文件无法读取：${error instanceof Error ? error.message : String(error)}`,
    })
    return null
  }
  try {
    return JSON.parse(text)
  } catch (error) {
    errors.push({
      source,
      file,
      flow: null,
      rule: 'json',
      ruleNumber: null,
      path: null,
      message: `文件不是合法 JSON：${error instanceof Error ? error.message : String(error)}`,
    })
    return null
  }
}

/**
 * 加载全部流程：系统目录 + 用户自建流程目录 + 用户覆盖目录。
 *
 * 加载顺序：先系统目录，再用户自建流程目录，最后用户覆盖目录。
 * 自建目录里每个 `.json` 是一份**完整流程定义**，走完整 `validateFlowSpec`
 * （十条规则全跑），`prompt_file` 相对自建目录解析；与系统流程同名时报
 * `duplicate-flow` 并跳过，系统流程不受任何影响。
 * 覆盖仍只对**系统流程**生效（`systemFlows` 只收录系统目录产物），行为零变化；
 * 生效定义在内存里合成，**系统文件一个字节都不会被改**。
 *
 * @param {object} [options] - 加载选项
 * @param {string|null} [options.systemDir=null] - 系统流程目录
 * @param {string|null} [options.userDir=null] - 用户覆盖目录
 * @param {string|null} [options.customDir=null] - 用户自建完整流程目录
 * @param {boolean} [options.allowBoundedCycles=true] - 是否允许被 `max_runs` 约束的有界环
 * @returns {{ flows: Map<string, FlowSpec>, errors: FlowError[] }} 生效流程与错误列表
 */
export function loadFlows(options = {}) {
  const systemDir = options.systemDir ?? null
  const userDir = options.userDir ?? null
  const customDir = options.customDir ?? null
  const allowBoundedCycles = options.allowBoundedCycles ?? true

  /** @type {Map<string, FlowSpec>} */
  const flows = new Map()
  /** @type {FlowError[]} */
  const errors = []
  /** @type {Map<string, FlowSpec>} */
  const systemFlows = new Map()

  if (typeof systemDir === 'string' && systemDir !== '') {
    const listed = listFlowFiles(systemDir)
    if (listed.error !== null) {
      errors.push({
        source: 'system',
        file: systemDir,
        flow: null,
        rule: 'directory',
        ruleNumber: null,
        path: null,
        message: `系统流程目录无法读取：${listed.error.message}`,
      })
    }
    for (const file of listed.files) {
      const raw = readJsonFile(file, 'system', errors)
      if (raw === null) continue
      const result = validateFlowSpec(raw, { source: 'system', file, allowBoundedCycles })
      errors.push(...result.errors)
      if (!result.ok || result.spec === null) continue
      flows.set(result.spec.name, result.spec)
      systemFlows.set(result.spec.name, result.spec)
    }
  }

  if (typeof customDir === 'string' && customDir !== '') {
    const listed = listFlowFiles(customDir)
    if (listed.error !== null) {
      // 自建流程目录不存在是常态（还没创建过流程），不算错误。
      if (listed.error.code !== 'ENOENT') {
        errors.push({
          source: 'user',
          file: customDir,
          flow: null,
          rule: 'directory',
          ruleNumber: null,
          path: null,
          message: `用户自建流程目录无法读取：${listed.error.message}`,
        })
      }
    }
    for (const file of listed.files) {
      const fileStem = basename(file, '.json')
      // 规则 1 由 validateFlowSpec 统一判定（含 name 与文件名一致），
      // 但非法文件名会先让 fileStem 无法成为合法流程名，这里单独报一条。
      if (!FLOW_NAME_PATTERN.test(fileStem)) {
        errors.push({
          source: 'user',
          file,
          flow: fileStem,
          rule: 'name',
          ruleNumber: 1,
          path: 'file',
          message: `自建流程文件名 "${fileStem}" 必须匹配 ${FLOW_NAME_PATTERN.source}`,
        })
        continue
      }
      const raw = readJsonFile(file, 'user', errors)
      if (raw === null) continue
      // 与系统流程同名：系统定义优先，自建文件整体跳过，绝不覆盖系统。
      if (systemFlows.has(fileStem)) {
        errors.push({
          source: 'user',
          file,
          flow: fileStem,
          rule: 'duplicate-flow',
          ruleNumber: null,
          path: 'name',
          message: `自建流程 "${fileStem}" 与系统流程同名：请使用另一个流程名`,
        })
        continue
      }
      // 完整定义，十条规则全跑；baseDir 由 file 推出，prompt_file 相对自建目录解析。
      const result = validateFlowSpec(raw, { source: 'user', file, allowBoundedCycles })
      errors.push(...result.errors)
      if (!result.ok || result.spec === null) continue
      flows.set(result.spec.name, result.spec)
    }
  }

  if (typeof userDir === 'string' && userDir !== '') {
    const listed = listFlowFiles(userDir)
    if (listed.error !== null) {
      // 用户覆盖目录不存在是常态（还没定制过），不算错误。
      if (listed.error.code !== 'ENOENT') {
        errors.push({
          source: 'user',
          file: userDir,
          flow: null,
          rule: 'directory',
          ruleNumber: null,
          path: null,
          message: `用户覆盖目录无法读取：${listed.error.message}`,
        })
      }
    }
    for (const file of listed.files) {
      const raw = readJsonFile(file, 'user', errors)
      if (raw === null) continue
      // 覆盖文件按**文件名**定位被覆盖的系统流程：文件名（去 .json）就是流程名。
      // 文件里写的 `name` 若与文件名不一致，由 applyFlowOverride 报出来并拒绝启动。
      const fileStem = basename(file, '.json')
      if (!FLOW_NAME_PATTERN.test(fileStem)) {
        errors.push({
          source: 'user',
          file,
          flow: fileStem,
          rule: 'name',
          ruleNumber: 1,
          path: 'file',
          message: `覆盖文件名 "${fileStem}" 必须匹配 ${FLOW_NAME_PATTERN.source}`,
        })
        continue
      }
      const systemSpec = systemFlows.get(fileStem)
      if (systemSpec === undefined) {
        errors.push({
          source: 'user',
          file,
          flow: fileStem,
          rule: 'override-unknown-flow',
          ruleNumber: null,
          path: 'name',
          message: `覆盖文件指向未知流程 "${fileStem}"：系统流程目录里没有同名流程`,
        })
        continue
      }
      const result = applyFlowOverride(systemSpec, raw, { source: 'user', file, allowBoundedCycles })
      errors.push(...result.errors)
      if (!result.ok || result.spec === null) {
        // 覆盖非法：这条流程拒绝启动，直接从可启动集合里摘掉。
        flows.delete(systemSpec.name)
        continue
      }
      flows.set(result.spec.name, result.spec)
    }
  }

  return { flows, errors }
}

/**
 * 内置流程目录：本包自带的 `flows/` 目录。
 *
 * 路径由 `src/lib/paths.js` 统一计算，本模块不自己拼路径，
 * 避免两处对「系统流程目录在哪」产生分歧。
 *
 * @returns {string} 目录绝对路径
 */
export function defaultSystemFlowsDir() {
  return SYSTEM_FLOWS_DIR
}

/**
 * 用户覆盖目录：`$DSH_HOME/config/flowboard/user-flows/`。
 *
 * 目录位置同样由 `src/lib/paths.js` 统一计算（它已经处理了
 * 运行时提供的 home、`$DSH_HOME` 与 `~/.dsh` 三级回退）。
 *
 * @param {Record<string, string|undefined>} [env=process.env] - 环境变量来源
 * @returns {string} 目录绝对路径
 */
export function defaultUserFlowsDir(env = process.env) {
  const configured = env?.DSH_HOME
  if (typeof configured === 'string' && configured.trim() !== '') {
    // 显式指定 home 时，直接按同一套目录结构推导。
    return join(resolve(configured.trim()), 'config', 'flowboard', 'user-flows')
  }
  return flowboardPaths().userFlowsDir
}

/**
 * 用户自建完整流程目录：`$DSH_HOME/config/flowboard/flows/`。
 *
 * 与 `defaultUserFlowsDir` 同一套 home 解析；目录在 `config` 类目下，
 * 与随包发布、只读的 `flows/` 系统目录是两个不同的位置。
 *
 * @param {Record<string, string|undefined>} [env=process.env] - 环境变量来源
 * @returns {string} 目录绝对路径
 */
export function defaultCustomFlowsDir(env = process.env) {
  const configured = env?.DSH_HOME
  if (typeof configured === 'string' && configured.trim() !== '') {
    return join(resolve(configured.trim()), 'config', 'flowboard', 'flows')
  }
  return flowboardPaths().customFlowsDir
}

/* -------------------------------------------------------------------------- *
 * The user directories: read/write ports for the panel
 * -------------------------------------------------------------------------- */

/**
 * Create the read/write port of one user override directory.
 *
 * One file per workflow: `fileOf(name)` answers `<dir>/<name>.json`, and the
 * name is checked against the same closed literal `FLOW_NAME_PATTERN` the
 * loader uses, so a caller can never turn `:name` into a path traversal or
 * point the port at the system flow directory. The system definitions are
 * never a write target of this port — it only knows `dir`.
 *
 * `write()` is an atomic replacement (a sibling temporary file renamed over
 * the target) so a reader sees either the old override or the new one, and
 * never a partial file. `read()` reports a missing file as `null`: a workflow
 * that has not been customized is the normal case, not an error.
 *
 * @param {string} dir - absolute path of the user override directory
 * @returns {{
 *   dir: string,
 *   fileOf: (name: string) => string | null,
 *   read: (name: string) => Promise<{ ok: true, raw: object | null, file: string } | { ok: false, message: string }>,
 *   write: (name: string, raw: object) => Promise<{ file: string, raw: object }>,
 *   remove: (name: string) => Promise<boolean>,
 * }} the port
 */
export function createFlowOverrideStore(dir) {
  const root = typeof dir === 'string' ? resolve(dir) : ''

  /**
   * @param {string} name - the workflow name
   * @returns {string | null} the override file, or null for an illegal name
   */
  function fileOf(name) {
    if (root === '' || typeof name !== 'string' || !FLOW_NAME_PATTERN.test(name)) return null
    return join(root, `${name}.json`)
  }

  return {
    dir: root,
    fileOf,

    /**
     * Read one override file.
     *
     * @param {string} name - the workflow name
     * @returns {Promise<{ ok: true, raw: object | null, file: string } | { ok: false, message: string }>} the read result
     */
    async read(name) {
      const file = fileOf(name)
      if (file === null) return { ok: false, message: `illegal workflow name: ${name}` }
      let text
      try {
        text = await fsp.readFile(file, 'utf8')
      } catch (error) {
        if (error?.code === 'ENOENT') return { ok: true, raw: null, file }
        return { ok: false, message: `override file could not be read: ${error instanceof Error ? error.message : String(error)}` }
      }
      try {
        const raw = JSON.parse(text)
        if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
          return { ok: false, message: 'override file must hold a JSON object' }
        }
        return { ok: true, raw, file }
      } catch (error) {
        return { ok: false, message: `override file is not valid JSON: ${error instanceof Error ? error.message : String(error)}` }
      }
    },

    /**
     * Write one override file atomically.
     *
     * @param {string} name - the workflow name
     * @param {object} raw - the override object
     * @returns {Promise<{ file: string, raw: object }>} the written file and content
     */
    async write(name, raw) {
      const file = fileOf(name)
      if (file === null) throw new Error(`illegal workflow name: ${name}`)
      const text = `${JSON.stringify(raw, null, 2)}\n`
      await atomicWrite(file, text)
      return { file, raw }
    },

    /**
     * Drop one override file; used to undo a customization with `{}`.
     *
     * @param {string} name - the workflow name
     * @returns {Promise<boolean>} true when a file was removed
     */
    async remove(name) {
      const file = fileOf(name)
      if (file === null) return false
      try {
        await fsp.rm(file)
        return true
      } catch (error) {
        if (error?.code === 'ENOENT') return false
        throw error
      }
    },
  }
}

/**
 * Create the read/write port of one user-authored flow directory.
 *
 * This is the third channel: unlike `createFlowOverrideStore`, the files here
 * hold **complete** FlowSpec definitions, not difference fields. One file per
 * workflow: `fileOf(name)` answers `<dir>/<name>.json`, and the name is
 * checked against the same closed literal `FLOW_NAME_PATTERN` the loader uses,
 * so a caller can never turn `:name` into a path traversal or point the port
 * at the system flow directory. The port only knows `dir`.
 *
 * `write()` is an atomic replacement (a sibling temporary file renamed over
 * the target) so a reader sees either the old definition or the new one, and
 * never a partial file. `read()` reports a missing file as `null`: a workflow
 * that has not been authored yet is the normal case, not an error.
 *
 * @param {string} dir - absolute path of the user-authored flow directory
 * @returns {{
 *   dir: string,
 *   fileOf: (name: string) => string | null,
 *   read: (name: string) => Promise<{ ok: true, raw: object | null, file: string } | { ok: false, message: string }>,
 *   write: (name: string, raw: object) => Promise<{ file: string, raw: object }>,
 *   remove: (name: string) => Promise<boolean>,
 * }} the port
 */
export function createFlowSpecStore(dir) {
  const root = typeof dir === 'string' ? resolve(dir) : ''

  /**
   * @param {string} name - the workflow name
   * @returns {string | null} the definition file, or null for an illegal name
   */
  function fileOf(name) {
    if (root === '' || typeof name !== 'string' || !FLOW_NAME_PATTERN.test(name)) return null
    return join(root, `${name}.json`)
  }

  return {
    dir: root,
    fileOf,

    /**
     * Read one authored definition file.
     *
     * @param {string} name - the workflow name
     * @returns {Promise<{ ok: true, raw: object | null, file: string } | { ok: false, message: string }>} the read result
     */
    async read(name) {
      const file = fileOf(name)
      if (file === null) return { ok: false, message: `illegal workflow name: ${name}` }
      let text
      try {
        text = await fsp.readFile(file, 'utf8')
      } catch (error) {
        if (error?.code === 'ENOENT') return { ok: true, raw: null, file }
        return { ok: false, message: `flow file could not be read: ${error instanceof Error ? error.message : String(error)}` }
      }
      try {
        const raw = JSON.parse(text)
        if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
          return { ok: false, message: 'flow file must hold a JSON object' }
        }
        return { ok: true, raw, file }
      } catch (error) {
        return { ok: false, message: `flow file is not valid JSON: ${error instanceof Error ? error.message : String(error)}` }
      }
    },

    /**
     * Write one complete definition atomically.
     *
     * @param {string} name - the workflow name
     * @param {object} raw - the complete FlowSpec object
     * @returns {Promise<{ file: string, raw: object }>} the written file and content
     */
    async write(name, raw) {
      const file = fileOf(name)
      if (file === null) throw new Error(`illegal workflow name: ${name}`)
      const text = `${JSON.stringify(raw, null, 2)}\n`
      await atomicWrite(file, text)
      return { file, raw }
    },

    /**
     * Drop one authored definition file.
     *
     * @param {string} name - the workflow name
     * @returns {Promise<boolean>} true when a file was removed
     */
    async remove(name) {
      const file = fileOf(name)
      if (file === null) return false
      try {
        await fsp.rm(file)
        return true
      } catch (error) {
        if (error?.code === 'ENOENT') return false
        throw error
      }
    },
  }
}
