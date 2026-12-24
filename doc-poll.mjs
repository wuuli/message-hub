import { DEFAULT_DOC_POLL, DEFAULT_SUBSCRIPTION_GC, InputError } from './config.mjs'
import {
  evaluateDocSubscription,
  formatDocDeliveryMessage,
  mergeDocStatePatch
} from './sources/lark-cli/doc-comments.mjs'
import {
  classifyDocError,
  recordDeliveryOutcome,
  recordDocPollBatch
} from './subscription-gc.mjs'
import { effectiveStatus, sanitizeErrorText } from './subscriptions.mjs'
import { buildDirectSendArgs } from './wakers/orca-direct/index.mjs'

function isTimeoutOrCycleAbort(error, parentSignal) {
  if (parentSignal?.aborted) return false
  return Boolean(error?.name === 'AbortError' || error?.name === 'TimeoutError' || error?.code === 'ABORT_ERR')
}

export async function runDocPollCycle({
  state,
  lark,
  directWaker = null,
  config = {},
  now = Date.now,
  signal,
  subSelector = null,
  dryRun = false,
  manual = false,
  actor = 'daemon',
  log = () => {},
  onAuthExpired = null
} = {}) {
  const store = state?.subscriptions
  if (!store) throw new InputError('状态库未初始化，无法执行文档评论轮询。')
  const docPollCfg = { ...DEFAULT_DOC_POLL, ...(config.docPoll ?? {}) }
  const gcCfg = { ...DEFAULT_SUBSCRIPTION_GC, ...(config.subscriptionGc ?? {}) }
  const startNow = now()

  if (!dryRun) {
    store.prune(startNow, actor)
  }

  let targets = []
  let totalActiveDocSubs = 0
  if (subSelector != null) {
    const sub = store.getDocSubscription(subSelector)
    if (!sub) throw new InputError('未找到对应的飞书云文档订阅。')
    const status = effectiveStatus(sub, startNow)
    if (status !== 'active') {
      throw new InputError(`文档订阅 #${sub.id} 当前状态为 ${status}，仅支持轮询 active 订阅。`)
    }
    targets = [sub]
    totalActiveDocSubs = store.query({ now: startNow, kind: 'doc', status: 'active' }).length
  } else {
    totalActiveDocSubs = store.query({ now: startNow, kind: 'doc', status: 'active' }).length
    targets = store.listDueDocSubscriptions(startNow, { ignoreBackoff: dryRun || manual })
  }

  if (!targets.length) {
    const checkedAt = new Date(now()).toISOString()
    if (!dryRun) state.set('lastDocPollAt', checkedAt)
    return {
      ok: true,
      checkedAt,
      dryRun,
      totalActiveDocSubs,
      polledCount: 0,
      authFailure: null,
      results: []
    }
  }

  if (!lark || typeof lark.run !== 'function') {
    throw new InputError('缺少可用的 lark-cli 客户端，无法执行文档评论轮询。')
  }
  if (!dryRun && (!directWaker || typeof directWaker.deliver !== 'function')) {
    throw new InputError('缺少可用的 Orca 直达投递器，无法投递文档评论事件。')
  }

  const runLark = (args, { operation = 'doc.poll', signal: callSignal, timeoutMs } = {}) =>
    lark.run(operation, args, { signal: callSignal ?? signal, timeoutMs })

  const maxConcurrency = Math.max(1, Math.min(docPollCfg.maxConcurrency, targets.length))
  const perSubTimeoutMs = Math.max(5_000, docPollCfg.perSubTimeoutSeconds * 1000)
  const userNameCache = new Map()
  const cycleAbort = new AbortController()

  const results = new Array(targets.length)
  const docPollOutcomes = []
  let authFailure = null
  let nextIndex = 0

  async function processOne(index) {
    const sub = targets[index]
    const subStartNow = now()
    const subSignals = [cycleAbort.signal, AbortSignal.timeout(perSubTimeoutMs)]
    if (signal) subSignals.push(signal)
    const subSignal = AbortSignal.any(subSignals)

    let evalRes
    try {
      evalRes = await evaluateDocSubscription(sub, {
        runLark,
        userNameCache,
        nowMs: subStartNow,
        signal: subSignal
      })
    } catch (error) {
      if (signal?.aborted) throw error
      if (cycleAbort.signal.aborted && authFailure) return

      const timedOut = isTimeoutOrCycleAbort(error, signal)
      const errorKind = timedOut ? 'transient' : classifyDocError(error)
      const sanitized = timedOut
        ? `单条文档订阅轮询超时（>${docPollCfg.perSubTimeoutSeconds}s）`
        : sanitizeErrorText(error)

      if (errorKind === 'auth' || errorKind === 'auth_scope') {
        if (!authFailure) {
          authFailure = {
            subscriptionId: sub.id,
            legacyId: sub.legacy_id ?? null,
            errorKind,
            error: sanitized
          }
          cycleAbort.abort()
        }
        results[index] = {
          id: sub.id,
          legacyId: sub.legacy_id ?? null,
          docToken: sub.docState?.docToken ?? sub.target,
          status: 'read_error',
          errorKind,
          authError: true,
          error: sanitized
        }
        return
      }

      docPollOutcomes.push({
        subscriptionId: sub.id,
        ok: false,
        errorKind,
        error: timedOut ? sanitized : error
      })
      results[index] = {
        id: sub.id,
        legacyId: sub.legacy_id ?? null,
        docToken: sub.docState?.docToken ?? sub.target,
        status: 'read_error',
        errorKind,
        authError: false,
        error: sanitized
      }
      return
    }

    if (evalRes.matches.length === 0) {
      if (!dryRun) {
        const prePatch = mergeDocStatePatch(sub.docState, evalRes.preDeliveryPatch, null)
        store.updateDocState(sub.id, prePatch, now(), { delivered: false, actor })
        docPollOutcomes.push({ subscriptionId: sub.id, ok: true })
      }
      results[index] = {
        id: sub.id,
        legacyId: sub.legacy_id ?? null,
        docToken: sub.docState?.docToken ?? sub.target,
        status: evalRes.baselineInitialized
          ? 'baseline_initialized'
          : evalRes.heldByQuietWindow
            ? 'held_quiet_window'
            : 'no_change',
        matches: 0
      }
      return
    }

    const { subject, body } = formatDocDeliveryMessage(sub, evalRes.matches, now())
    const replyIds = evalRes.matches.map((m) => m.reply_id).filter(Boolean)

    if (dryRun) {
      results[index] = {
        id: sub.id,
        legacyId: sub.legacy_id ?? null,
        docToken: sub.docState?.docToken ?? sub.target,
        status: 'dry_run_match',
        matches: evalRes.matches.length,
        replyIds,
        subject,
        body,
        args: buildDirectSendArgs(sub, { subject, bodyFile: '<temp-body-file>' })
      }
      return
    }

    const deliverySignals = [cycleAbort.signal, AbortSignal.timeout(perSubTimeoutMs)]
    if (signal) deliverySignals.push(signal)
    const deliverySignal = AbortSignal.any(deliverySignals)
    const delivery = await directWaker.deliver({ sub, subject, body, signal: deliverySignal })
    if (delivery.ok) {
      const mergedPatch = mergeDocStatePatch(sub.docState, evalRes.preDeliveryPatch, evalRes.postDeliveryPatch)
      store.updateDocState(sub.id, mergedPatch, now(), {
        delivered: true,
        actor,
        auditDetail: {
          matches: evalRes.matches.length,
          replyIds,
          messageId: delivery.receipt?.messageId ?? null
        }
      })
      docPollOutcomes.push({ subscriptionId: sub.id, ok: true })
      results[index] = {
        id: sub.id,
        legacyId: sub.legacy_id ?? null,
        docToken: sub.docState?.docToken ?? sub.target,
        status: 'delivered',
        matches: evalRes.matches.length,
        replyIds,
        messageId: delivery.receipt?.messageId ?? null
      }
      return
    }

    // Delivery failed: commit ONLY preDeliveryPatch; NEVER advance postDeliveryPatch cursors.
    const preOnlyPatch = { ...mergeDocStatePatch(sub.docState, evalRes.preDeliveryPatch, null), nextPollAt: 0 }
    const failNow = now()
    store.updateDocState(sub.id, preOnlyPatch, failNow, { delivered: false, actor })
    const outcome = recordDeliveryOutcome(store, sub.id, {
      ok: false,
      errorKind: delivery.errorKind,
      error: delivery.error
    }, {
      now: failNow,
      settings: gcCfg,
      actor
    })
    docPollOutcomes.push({ subscriptionId: sub.id, ok: true, preserveDeliveryError: true })
    results[index] = {
      id: sub.id,
      legacyId: sub.legacy_id ?? null,
      docToken: sub.docState?.docToken ?? sub.target,
      status: 'delivery_failed',
      matches: evalRes.matches.length,
      replyIds,
      errorKind: delivery.errorKind,
      retired: Boolean(outcome.retired),
      error: sanitizeErrorText(delivery.error)
    }
  }

  async function worker() {
    while (!cycleAbort.signal.aborted && !signal?.aborted) {
      const idx = nextIndex
      if (idx >= targets.length) break
      nextIndex += 1
      await processOne(idx)
    }
  }

  await Promise.all(Array.from({ length: maxConcurrency }, () => worker()))

  const compactResults = results.filter(Boolean)

  if (!dryRun && docPollOutcomes.length > 0) {
    const readErrorCount = docPollOutcomes.filter((entry) => !entry.ok).length
    const sampleSize = Math.max(totalActiveDocSubs, docPollOutcomes.length)
    const globalErrorRatio = sampleSize >= 4 ? readErrorCount / sampleSize : null
    await recordDocPollBatch(store, docPollOutcomes, {
      now: now(),
      settings: gcCfg,
      totalActiveDocSubs,
      globalErrorRatio,
      actor,
      checkAuth: typeof lark.auth === 'function'
        ? async () => {
            try {
              const info = await lark.auth()
              return { valid: Boolean(info && (info.ownerId || info.valid === true || info.ok === true)) }
            } catch {
              return { valid: false }
            }
          }
        : null
    })
  }

  const finishedNow = now()
  if (!dryRun && compactResults.some((item) => item.status === 'delivered')) {
    store.writeSnapshot(finishedNow, { silentWarnDays: gcCfg.silentWarnDays })
  }
  if (authFailure) {
    log(`文档评论轮询检测到飞书鉴权异常（${authFailure.errorKind}），已中止本轮。`)
    if (!dryRun && typeof onAuthExpired === 'function') {
      await onAuthExpired(finishedNow, authFailure)
    }
  } else if (!dryRun) {
    state.set('lastDocPollAt', new Date(finishedNow).toISOString())
  }

  return {
    ok: !authFailure,
    checkedAt: new Date(finishedNow).toISOString(),
    dryRun,
    totalActiveDocSubs,
    polledCount: compactResults.length,
    authFailure,
    results: compactResults
  }
}
