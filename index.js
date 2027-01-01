/**
 * dsh-flowboard — Host half.
 *
 * One external event becomes one **native** DSH Session, and a closed workflow
 * specification carries that session to a terminal state. This module is the
 * assembly: it wires the layers under `src/lib/` into the host, and it owns
 * no business logic of its own.
 *
 * | Layer | Module | Job |
 * | --- | --- | --- |
 * | paths | `src/lib/paths.js` | resolves the three locations the plugin owns under the Harness home |
 * | store | `src/lib/store.js` | the durable ledger (`state.json`) |
 * | audit | `src/lib/audit.js` | the append-only trail (`audit.jsonl`) |
 * | flows | `src/lib/flows.js` | loads and validates the closed FlowSpec set |
 * | sources | `src/lib/sources.js` | the detection-source registry and the loopback ingress fence |
 * | sources config | `src/lib/sources-config.js` | the user's source definitions (`config/flowboard/sources.json`) |
 * | scheduler | `src/lib/scheduler.js` | when the polling and watching sources are asked |
 * | engine | `src/lib/engine.js` | the pure state machine (`decideNext`) |
 * | executor | `src/lib/executor.js` | turns a decision into a native Session through `ctx.webhookRuntime` |
 * | receipt | `src/lib/receipt.js` | the `flowboard_report` tool and the receipt contract |
 * | bindings | `src/lib/bindings.js` | binds a run token to the session that runs the step |
 * | routes | `src/lib/routes.js` | the panel API and the loopback ingress |
 *
 * Three rules shape the assembly:
 *
 *  1. **Fail early, fail soft.** A missing `webhookRuntime` means the plugin
 *     cannot open a session at all, so it refuses to activate — loudly, and
 *     before anything is written. Everything after that point is best-effort:
 *     one broken flow definition, one failing source, one rejected receipt
 *     must never take the plugin down.
 *  2. **No token ever reaches a log, a file, or the repository.** The ingress
 *     token comes from the configuration or from the environment; when
 *     neither supplies one, a token is minted at runtime and never written
 *     anywhere.
 *  3. **The host owns the session.** The plugin never creates a session, a
 *     workspace, or a session store by hand; it asks `ctx.webhookRuntime` to
 *     dispatch a delivery and lets the host runtime assemble the Session.
 *
 * @module dsh-flowboard
 */

import { randomBytes } from 'node:crypto'
import path from 'node:path'

import { openAudit } from './src/lib/audit.js'
import { bindFromSessionEvent } from './src/lib/bindings.js'
import { createConfigTool } from './src/lib/config-tool.js'
import { createExecutor, EXECUTOR_KIND, readSessionMetadata } from './src/lib/executor.js'
import { createFlowOverrideStore, createFlowSpecStore, loadFlows } from './src/lib/flows.js'
import { probeFsWatch } from './src/lib/fs-watch.js'
import { probeHttpPoll } from './src/lib/http-poll.js'
import { FLOWBOARD_DIR, flowboardPaths, resolveDshHome } from './src/lib/paths.js'
import { createReportTool } from './src/lib/receipt.js'
import { bindDeliveries } from './src/lib/permissions.js'
import { createRoutes } from './src/lib/routes.js'
import { createScheduler } from './src/lib/scheduler.js'
import { registerSkillProvider } from './src/lib/skill.js'
import { createDefaultSourceRegistry } from './src/lib/sources.js'
import { createSourcesConfigStore } from './src/lib/sources-config.js'
import { sourceKindRegistry } from './src/lib/source-kinds.js'
import * as sdk from './src/lib/sdk.js'
import { openObservedStore } from './src/lib/state-summary.js'

/** Cordis function-plugin name. */
export const name = 'dsh-flowboard'

/** Cordis service a third-party bundle injects to register a source kind. */
export const provide = 'flowboardSources'

/**
 * Host services this plugin needs before it can act.
 *
 * `webhookRuntime` is the Session factory — without it the plugin has
 * nothing to open, so the whole plugin stays inactive rather than
 * half-working. `webServer` carries the panel API and the loopback ingress.
 * `connection` supplies the admission facts the panel fences on, and
 * `connection.authentication` is the credential verifier that
 * `connection.admit()` reads: the host refuses to answer `admit()` for a
 * caller that did not inject it, so the panel's fence needs it explicitly.
 * `tools` carries the receipt tool.
 */
export const inject = [
  'webhookRuntime',
  'permissionPresets',
  'webServer',
  'connection',
  'connection.authentication',
  'credentials',
  'tools',
]

/** Default number of flows that may run at the same time. */
export const DEFAULT_MAX_CONCURRENT_FLOWS = 4

/** Default step timeout, in milliseconds (30 minutes). */
export const DEFAULT_STEP_TIMEOUT_MS = 30 * 60 * 1000

/** Default cap on one audit segment, in bytes (5 MiB). */
export const DEFAULT_MAX_AUDIT_BYTES = 5 * 1024 * 1024

/** How often the timeout sweep runs, in milliseconds. */
export const TIMEOUT_SWEEP_INTERVAL_MS = 30 * 1000

/** Id of the webhook rule this plugin registers on the host webhook runtime. */
export const FLOWBOARD_RULE_ID = 'flowboard'

/**
 * Whether a value is a plain JSON object.
 *
 * @param {unknown} value - candidate
 * @returns {boolean} true when the value is a non-null, non-array object
 */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Read a trimmed string field.
 *
 * @param {unknown} value - candidate
 * @returns {string | undefined} the trimmed string, or undefined
 */
function readString(value) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/**
 * Read a positive integer field.
 *
 * @param {unknown} value - candidate
 * @returns {number | undefined} the number, or undefined
 */
function readPositiveInteger(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  if (!Number.isInteger(value) || value <= 0) return undefined
  return value
}

/**
 * Parse a duration literal into milliseconds.
 *
 * The literals are the ones the FlowSpec uses: `30m`, `90s`, `2h`, `500ms`.
 * An unusable literal yields undefined, so the caller keeps its default.
 *
 * @param {unknown} value - candidate
 * @returns {number | undefined} the duration in milliseconds, or undefined
 */
function parseDurationMs(value) {
  const literal = readString(value)
  if (literal === undefined) return undefined
  const matched = /^(\d+)(ms|s|m|h)$/.exec(literal)
  if (matched === null) return undefined
  const amount = Number(matched[1])
  if (!Number.isFinite(amount) || amount <= 0) return undefined
  const unit = matched[2]
  if (unit === 'ms') return amount
  if (unit === 's') return amount * 1000
  if (unit === 'm') return amount * 60 * 1000
  return amount * 60 * 60 * 1000
}

/**
 * Resolve the plugin configuration.
 *
 * The configuration comes from the profile's patch layer, and every field
 * falls back to a default. A field the configuration supplies in a shape the
 * plugin cannot use is ignored rather than fatal: a malformed option must
 * not stop the plugin from serving the panel.
 *
 * @param {unknown} config - the raw configuration
 * @param {unknown} env - the environment the configuration may read
 * @returns {{
 *   userFlowsDir: string | undefined,
 *   customFlowsDir: string | undefined,
 *   defaultStepTimeout: number,
 *   maxConcurrentFlows: number,
 *   maxAuditBytes: number,
 *   ingestToken: string | undefined,
 *   detectMissingReceipt: boolean,
 * }} the resolved configuration
 */
export function resolveConfig(config, env = process.env) {
  const source = isPlainObject(config) ? config : {}

  const userFlowsDir = readString(source.userFlowsDir)
  const customFlowsDir = readString(source.customFlowsDir)
  const defaultStepTimeout =
    readPositiveInteger(source.defaultStepTimeout) ??
    parseDurationMs(source.defaultStepTimeout) ??
    DEFAULT_STEP_TIMEOUT_MS
  const maxConcurrentFlows =
    readPositiveInteger(source.maxConcurrentFlows) ?? DEFAULT_MAX_CONCURRENT_FLOWS
  const maxAuditBytes = readPositiveInteger(source.maxAuditBytes) ?? DEFAULT_MAX_AUDIT_BYTES

  // The ingress token is a credential: it is read from the configuration or
  // from the environment, and it is never written to a file or a log. When
  // neither supplies one, the caller mints a runtime token instead.
  const ingestToken = readString(source.ingestToken) ?? readString(env?.FLOWBOARD_INGEST_TOKEN)

  // The missing-receipt detection is the plugin's single point of
  // degradation: turning it off falls back to the timeout sweep, which
  // asks a human later but never misses a flow.
  const detectMissingReceipt =
    typeof source.detectMissingReceipt === 'boolean' ? source.detectMissingReceipt : true

  return {
    userFlowsDir,
    customFlowsDir,
    defaultStepTimeout,
    maxConcurrentFlows,
    maxAuditBytes,
    ingestToken,
    detectMissingReceipt,
  }
}

/**
 * Mint a runtime ingress token.
 *
 * The token lives only in memory: it is handed to the source registry and
 * never written anywhere. An operator who wants a stable token configures
 * one; an operator who does not gets one that changes on every restart,
 * which is the safe default for a credential that gates a loopback route.
 *
 * @returns {string} a fresh token
 */
function mintIngestToken() {
  return randomBytes(24).toString('hex')
}

/**
 * Build the logger facade used for this plugin's warnings.
 *
 * @param {unknown} ctx - the plugin context
 * @returns {{ warn: (message: string) => void, info?: (message: string) => void }} the logger
 */
function makeLogger(ctx) {
  const warn = (message) => {
    const logger = ctx?.logger
    try {
      if (typeof logger === 'function') {
        const named = logger('flowboard')
        if (typeof named?.warn === 'function') {
          named.warn(message)
          return
        }
      }
      if (typeof logger?.warn === 'function') {
        logger.warn(message)
        return
      }
    } catch {
      // A logger that throws must not become the reason the plugin failed.
    }
    console.error(`[flowboard] ${message}`)
  }
  return { warn }
}

/**
 * Install the plugin.
 *
 * The order below is the order the layers depend on: paths, then the store
 * and the audit trail, then the flow definitions, then the sources, then the
 * executor, then the tool, then the routes, then the timeout sweep.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx - the plugin context
 * @param {unknown} [config] - the plugin configuration
 * @returns {void}
 */
export function apply(ctx, config) {
  // ① The one hard dependency. A plugin that cannot open a session must not
  // activate at all: a half-working plugin is harder to diagnose than an
  // absent one.
  if (ctx?.webhookRuntime === undefined || ctx?.webhookRuntime === null) {
    throw new Error('dsh-flowboard requires the webhookRuntime service')
  }

  const resolved = resolveConfig(config, process.env)
  const logger = makeLogger(ctx)

  // ② The durable ledger and its read-only state projection.
  const paths = flowboardPaths(ctx)
  const observer = openObservedStore(paths)
  const { store } = observer
  ctx.effect(() => observer.dispose, 'flowboard: state subscriptions')

  // ②b The public source-kind registry. Core registers only its own kinds;
  //     third-party bundles inject `flowboardSources` and register theirs.
  //     Registering a kind re-reads the sources file so definitions that
  //     were disabled while the kind was missing come back to life.
  const sourceKindsService = {
    sdk,
    getStateSummary: observer.getStateSummary,
    subscribeState: observer.subscribeState,
    /**
     * Resolve a named credential on behalf of a third-party adapter.
     *
     * Cordis restricts property reads on a plugin's fiber to its `inject`
     * list, so an adapter cannot read `ctx.credentials` or `ctx.root`
     * itself. Core declares `credentials` and forwards the lookup here.
     *
     * @param {string} key - credential name
     * @returns {Promise<string | null>} the value, or null when unavailable
     */
    async resolveCredential(key) {
      try {
        const record = await ctx.credentials?.resolve?.(key)
        const value = record?.value ?? record
        return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
      } catch {
        return null
      }
    },
    registerKind(spec) {
      const dispose = sourceKindRegistry.register(spec)
      void refreshScheduler()
      return () => {
        dispose()
        void refreshScheduler()
      }
    },
    list: () => sourceKindRegistry.snapshot(),
    get: (kind) => sourceKindRegistry.get(kind),
    has: (kind) => sourceKindRegistry.has(kind),
    onChange: (listener) => sourceKindRegistry.onChange(listener),
  }
  ctx.effect(() => {
    if (ctx.reflect?.provide) return ctx.reflect.provide(provide, sourceKindsService)
    if (ctx.provide) return ctx.provide(provide, sourceKindsService)
    return () => {}
  }, 'flowboard: source kinds')

  // ③ The audit trail shares the ledger's Harness home.
  const audit = openAudit(paths.auditFile, { ctx })

  // ④ The flow definitions. A definition that fails to load disables only
  // itself: the other workflows keep working.
  let flows = { flows: new Map(), errors: [] }
  try {
    flows = loadFlows({
      systemDir: paths.systemFlowsDir,
      userDir: resolved.userFlowsDir ?? paths.userFlowsDir,
      customDir: resolved.customFlowsDir ?? paths.customFlowsDir,
    })
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    logger.warn(`the flow definitions could not be loaded: ${detail}`)
  }
  for (const failure of flows.errors ?? []) {
    const name = readString(failure?.flow) ?? 'unknown'
    const detail = readString(failure?.message) ?? 'the definition is not usable'
    logger.warn(`the workflow "${name}" is disabled: ${detail}`)
  }

  // ⑤ The detection sources. The ingress token is a credential, so it never
  // reaches a log or a file.
  const ingestToken = resolved.ingestToken ?? mintIngestToken()
  const sources = createDefaultSourceRegistry({ loopbackToken: ingestToken })

  // ⑥ The executor: the only place that opens a native session.
  const deliveries = bindDeliveries(ctx.webhookRuntime)
  ctx.effect(() => deliveries.close, 'flowboard: pending webhook deliveries')
  const executor = createExecutor({
    ctx,
    store,
    audit,
    flows: flows.flows,
    sources,
    webhookRuntime: deliveries,
    hostPermissionSources: config?.hostPermissionSources,
    logger,
  })

  // ⑦ The webhook rule. The executor dispatches a delivery of kind
  // `dsh-flowboard`; this rule is the one that turns that delivery into a
  // native Session request. The host runtime owns the Session: it resolves
  // the Workspace, mounts the Agent preset, applies the permission preset,
  // sets the title, and admits the prompt.
  ctx.effect(
    () =>
      ctx.webhookRuntime.register({
        id: FLOWBOARD_RULE_ID,
        kind: EXECUTOR_KIND,

        /**
         * Turn one delivery into one Session request.
         *
         * @param {object} delivery - the verified delivery
         * @param {AbortSignal} signal - aborts when the rule is disposed
         * @returns {object | null} the session request, or null to do nothing
         */
        run(delivery, signal) {
          signal.throwIfAborted()
          if (!deliveries.consume(delivery)) return null
          const event = delivery?.event
          if (!isPlainObject(event)) return null

          const workspacePath = readString(event.workspacePath)
          const prompt = readString(event.prompt)
          const title = readString(event.title)
          if (workspacePath === undefined || prompt === undefined || title === undefined) return null

          const request = {
            workspacePath,
            title,
            prompt,
            agentPreset: readString(event.agentPreset) ?? 'standard',
            permissionPreset: readString(event.permissionPreset) ?? 'read-only',
          }
          // The stable ids are independent association fields, never recovered
          // by parsing the title. The current host ignores this optional
          // field on the Session request, so the durable copy is the ledger's.
          const metadata = readSessionMetadata(delivery)
          if (metadata !== undefined) request.metadata = metadata
          // The model selection is optional and closed: without one the
          // session uses the host's current default.
          const model = event.model
          if (isPlainObject(model)) {
            const provider = readString(model.provider)
            const modelId = readString(model.model)
            if (provider !== undefined && modelId !== undefined) {
              const selection = { provider, model: modelId }
              const effort = readString(model.reasoningEffort)
              if (effort !== undefined) selection.reasoningEffort = effort
              if (typeof model.maxTokens === 'number' && Number.isInteger(model.maxTokens) && model.maxTokens > 0) {
                selection.maxTokens = model.maxTokens
              }
              request.model = selection
            }
          }
          return request
        },
      }),
    'flowboard: webhook rule',
  )

  // ⑧ The receipt tool. The tool is bound to the live ledger, so a receipt
  // filed by the model lands in the ledger before the executor reads it.
  ctx.effect(
    () =>
      ctx.tools.register(
        createReportTool({
          getPendingRuns: () => store.state?.pendingRuns ?? {},
          getReceipts: () => store.state?.receipts ?? {},
          onReceipt: (payload) => {
            void executor.onReceipt(payload)
          },
        }),
      ),
    'flowboard: receipt tool',
  )

  // ⑨ The user's source definitions. The configuration module owns the
  // file name and the layout; the home it resolves against is the same
  // home the ledger uses, so the two never drift apart. The definitions
  // live in the `config` category, next to the user's flow overrides,
  // because a file a person edits by hand belongs to `config`.
  const sourcesConfig = createSourcesConfigStore(
    path.join(resolveDshHome(ctx), 'config', FLOWBOARD_DIR),
  )

  // ⑩ The scheduler. It owns the timing of the polling and the watching
  // sources; the events it produces travel the same pipeline as the
  // loopback ingress, so a polled event opens a flow exactly like a
  // webhook event does.
  //
  // The scheduler reads the definitions from the file, so a change the
  // panel made is picked up by `refresh()` — no restart, no reload.
  const scheduler = createScheduler({
    ctx,
    store,
    audit,
    sourcesConfig,
    executor,
    deps: { logger },
  })

  /**
   * Tell the scheduler that the definitions changed.
   *
   * A refresh that fails is reported and swallowed: the file is already
   * written, and the next refresh picks the change up anyway.
   *
   * @returns {Promise<void>} resolves once the scheduler reconciled
   */
  async function refreshScheduler() {
    try {
      await scheduler.refresh()
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      logger.warn(`the scheduler could not reload the sources: ${detail}`)
    }
  }

  /**
   * The store the routes write to.
   *
   * It is the same store, wrapped: every write tells the scheduler to
   * reconcile. The wrapper is the *only* thing that knows about the
   * scheduler here — the route layer keeps writing a plain store, and
   * the scheduler keeps reading a plain store, so neither depends on the
   * other.
   *
   * @param {object} config - the configuration to write
   * @returns {Promise<void>} resolves once the file holds the new content
   */
  const notifyingSourcesConfig = {
    configDir: sourcesConfig.configDir,
    file: sourcesConfig.file,
    load: () => sourcesConfig.load(),
    async save(config) {
      await sourcesConfig.save(config)
      await refreshScheduler()
    },
    async update(mutate) {
      const stored = await sourcesConfig.update(mutate)
      await refreshScheduler()
      return stored
    },
  }
  ctx.effect(
    () => {
      void scheduler.start().catch((error) => {
        const detail = error instanceof Error ? error.message : String(error)
        logger.warn(`the scheduler could not be started: ${detail}`)
      })
      return () => scheduler.close()
    },
    'flowboard: scheduler',
  )

  // ⑪ The panel API and the loopback ingress. The route layer registers
  // itself on the web server when there is one.
  //
  // The source-management endpoints write the definitions file; the
  // scheduler is told afterwards, so the running build agrees with the
  // file without a restart.
  const userFlowsDir = resolved.userFlowsDir ?? paths.userFlowsDir
  const customFlowsDir = resolved.customFlowsDir ?? paths.customFlowsDir
  const flowOverrides = createFlowOverrideStore(userFlowsDir)
  // The third channel: complete user-authored FlowSpec definitions. It is a
  // sibling of `flowOverrides`, not a replacement for it.
  const flowSpecs = createFlowSpecStore(customFlowsDir)

  /**
   * Reload the effective definitions after an override was saved.
   *
   * The executor and the route layer both hold `flows`: the same spec Map
   * and the same error list. Replacing its contents in place makes a saved
   * override change which step the next event opens without a restart.
   *
   * @returns {object} the reloaded definitions
   */
  function reloadFlows() {
    const reloaded = loadFlows({
      systemDir: paths.systemFlowsDir,
      userDir: userFlowsDir,
      customDir: customFlowsDir,
    })
    const specs = executor.getFlows()
    specs.clear()
    for (const [name, spec] of reloaded.flows) specs.set(name, spec)
    flows.flows = specs
    flows.errors = reloaded.errors
    return reloaded
  }

  const routes = createRoutes({
    ctx,
    webServer: ctx.webServer,
    connection: ctx.connection,
    store,
    audit,
    flows,
    sources,
    executor,
    ingestToken,
    logger,
    sourcesConfig: notifyingSourcesConfig,
    probeHttpPoll,
    probeFsWatch,
    userFlowsDir,
    flowOverrides,
    reloadFlows,
  })
  ctx.effect(() => () => routes.dispose(), 'flowboard: routes')

  // ⑪b The conversational configuration tool. It runs in the host process,
  //     calling the same stores and validators the panel calls, so a source
  //     or a workflow created in a conversation takes effect immediately.
  //     The deps are live getters: `flows` is replaced in place by
  //     `reloadFlows`, and the tool must always see the current object.
  ctx.effect(
    () =>
      ctx.tools.register(
        createConfigTool({
          get ctx() { return ctx },
          get logger() { return logger },
          get store() { return store },
          get audit() { return audit },
          get flows() { return flows },
          get executor() { return executor },
          get sources() { return sources },
          get sourcesConfig() { return notifyingSourcesConfig },
          get flowOverrides() { return flowOverrides },
          get flowSpecs() { return flowSpecs },
          get customFlowsDir() { return customFlowsDir },
          get userFlowsDir() { return userFlowsDir },
          get reloadFlows() { return reloadFlows },
          get probeHttpPoll() { return probeHttpPoll },
          get probeFsWatch() { return probeFsWatch },
        }),
      ),
    'flowboard: config tool',
  )

  // ⑪c The skill provider. `skills` is an optional host service, so the
  //     dependency is declared with a runtime ctx.inject rather than in the
  //     top-level `inject` list: a build without the service still activates.
  //     A missing SKILL.md only omits the catalog entry, never the plugin.
  registerSkillProvider(ctx, { logger })

  // ⑫ The session binding. Facts that bind a run token to its session:
  //
  //  - the **title**: the step's title ends in `· <runToken>`, and the token
  //    belongs to exactly one run, so a session whose title carries it *is*
  //    that run's session. This is the primary binding: it needs neither the
  //    prompt to be admitted nor the model to answer.
  //  - the **metadata**: the delivery carries `flowId`, `subjectId`,
  //    `stepId` and `runToken` as independent association fields, so the
  //    readable title never has to hold the stable ids.
  //  - the **prompt**: the first user message carries the same marker, so
  //    the token is owned by its session before the model calls the tool.
  //    This is the auxiliary binding, and it is best-effort.
  //
  //  The missing-receipt detection rides on the same listener: a turn that
  //  ended without a receipt is a `report_missing`, and the flow waits for
  //  a human instead of moving on.
  ctx.on(
    'session/event',
    (session, event) => {
      try {
        const sessionId = readString(session?.id)
        const type = readString(event?.type)

        if (type === 'session/title') {
          const title = readString(event?.data?.title)
          if (title === undefined || sessionId === undefined) return
          void executor.bindFromTitle(title, sessionId).catch((error) => {
            const detail = error instanceof Error ? error.message : String(error)
            logger.warn(`the title binding failed: ${detail}`)
          })
          return
        }

        if (type === 'turn/end') {
          if (!resolved.detectMissingReceipt || sessionId === undefined) return
          void executor.detectMissingReceipt(sessionId, event?.data?.reason).catch((error) => {
            const detail = error instanceof Error ? error.message : String(error)
            logger.warn(`the missing-receipt detection failed: ${detail}`)
          })
          return
        }

        const runs = store.state?.pendingRuns
        if (!isPlainObject(runs) || Object.keys(runs).length === 0) return
        bindFromSessionEvent(event, runs, sessionId)
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        logger.warn(`the session binding failed: ${detail}`)
      }
    },
    { global: true },
  )

  // ⑬ The timeout sweep. A step that overruns its timeout waits for a human;
  // it is never re-run automatically.
  const sweep = () => {
    void (async () => {
      try {
        await executor.checkTimeouts()
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        logger.warn(`the timeout sweep failed: ${detail}`)
      }
    })()
  }
  ctx.effect(() => {
    const timer = setInterval(sweep, TIMEOUT_SWEEP_INTERVAL_MS)
    return () => clearInterval(timer)
  }, 'flowboard: timeout sweep')

  // ⑭ The ledger is flushed when the plugin unloads, so a shutdown never
  // loses a receipt that was already filed.
  ctx.effect(
    () =>
      async () => {
        try {
          await executor.flushReceipts()
          await store.flush()
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error)
          logger.warn(`the ledger could not be flushed: ${detail}`)
        }
      },
    'flowboard: flush',
  )
}
