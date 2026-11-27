import fs from 'fs'
import path from 'path'
import { storeManager } from '../store'
import { logger } from '../logger'
import { writeBufferFully } from '../utils/m3u8SpillPack'
import type { DownloadCommand, ManagedFetchHandle } from './types'
import {
  computeOptimalChunkSize,
  parseUrlHost,
  resolveConcurrencyProfile,
  sanitizeOutboundHeaders
} from './httpClient'
import {
  AdaptiveConcurrencyController,
  CdnNodePool,
  DynamicRangeScheduler,
  parseVeloraProgressFile,
  type ActiveRangeTask
} from './rangeScheduler'
import {
  fetchWithManagedTimeout,
  formatTransientErrorMessage,
  getTransientRetryDelay,
  isTransientNetworkError,
  sleepWithAbort
} from './retryAndDiag'

export interface DirectRunnerHost {
  buildTaskHeaders: (cmd: DownloadCommand, targetUrl?: string) => Record<string, string>
  refreshCommandPanLink: (cmd: DownloadCommand, forceSession?: boolean) => Promise<boolean>
  sendProgress: (payload: any) => void
  getTaskSpeed: (id: string) => number
}

const AUTH_STATUS_CODES = new Set([401, 403, 410, 412])
const THROTTLE_STATUS_CODES = new Set([429, 503])

/**
 * 通用直链与网盘资源（MP4 / AVI / ISO 等）的断点续传、多 CDN 调度、302 缓存、AIMD 自适应并发与动态尾块拆分加速
 */
export async function downloadDirectFileTask(
  cmd: DownloadCommand,
  abortController: AbortController,
  host: DirectRunnerHost
): Promise<{ filePath: string; fileSize: number }> {
  const { id, savePath, startBytes = 0 } = cmd
  const progressPath = savePath + '.velora'

  let rawSavedProgress: any = null
  if (fs.existsSync(progressPath)) {
    try {
      rawSavedProgress = JSON.parse(fs.readFileSync(progressPath, 'utf8'))
    } catch {}
  }

  let maxMemoryMB = 128
  try {
    maxMemoryMB = (await storeManager.getSetting('maxMemoryBufferMB')) || 128
  } catch {
    maxMemoryMB = 128
  }
  const maxMemoryBytes = maxMemoryMB * 1024 * 1024

  const dir = path.dirname(savePath)
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true })
  }

  let activeUrl = cmd.url
  const buildHeaders = (targetUrl: string): Record<string, string> => host.buildTaskHeaders(cmd, targetUrl)
  let activeHeaders = buildHeaders(activeUrl)

  const initialUrls =
    Array.isArray(cmd.candidateUrls) && cmd.candidateUrls.length > 0 ? cmd.candidateUrls : [activeUrl]
  const nodePool = new CdnNodePool(initialUrls)

  let panLinkVersion = 0
  let panRefreshPromise: Promise<boolean> | null = null
  const ensurePanLinkRefreshed = async (forceSession = true): Promise<boolean> => {
    if (!cmd.panContext) return false
    if (!panRefreshPromise) {
      panRefreshPromise = host.refreshCommandPanLink(cmd, forceSession)
        .then((ok) => {
          if (ok) {
            panLinkVersion++
            activeUrl = cmd.url
            activeHeaders = buildHeaders(activeUrl)
            const nextCandidates =
              Array.isArray(cmd.candidateUrls) && cmd.candidateUrls.length > 0
                ? cmd.candidateUrls
                : [activeUrl]
            nodePool.replaceUrls(nextCandidates)
          }
          return ok
        })
        .finally(() => {
          panRefreshPromise = null
        })
    }
    return panRefreshPromise
  }

  let isRangeSupported = false
  let totalBytes = cmd.totalBytes && cmd.totalBytes > 0 ? cmd.totalBytes : 0
  let initialFullResponseHandle: ManagedFetchHandle | null = null

  for (let probeAttempt = 0; probeAttempt < 2; probeAttempt++) {
    let probeHandle: ManagedFetchHandle | null = null
    let transferToStream = false
    const probeUrl = activeUrl
    try {
      probeHandle = await fetchWithManagedTimeout(
        probeUrl,
        { headers: { ...activeHeaders, Range: 'bytes=0-0' }, signal: abortController.signal as any },
        15000
      )
      const checkRes = probeHandle.response
      if (checkRes.status === 206) {
        isRangeSupported = true
        const cr = checkRes.headers.get('content-range')
        if (cr) {
          const match = cr.match(/\/(\d+)/)
          if (match && (!totalBytes || totalBytes === 0)) {
            totalBytes = parseInt(match[1], 10)
          }
        }
        const meta = (checkRes as any).__veloraFetchMeta
        if (meta?.finalUrl && meta.finalUrl !== probeUrl) {
          nodePool.setResolvedUrl(probeUrl, meta.finalUrl, Boolean(meta.strippedCredentials))
        }
        try { await checkRes.body?.cancel?.() } catch {}
        break
      } else if (checkRes.status === 200) {
        isRangeSupported = false
        const cl = checkRes.headers.get('content-length')
        if (cl && totalBytes === 0) {
          totalBytes = parseInt(cl, 10)
        }
        initialFullResponseHandle = probeHandle
        transferToStream = true
        break
      } else if (AUTH_STATUS_CODES.has(checkRes.status) && cmd.panContext && probeAttempt === 0) {
        try { await checkRes.body?.cancel?.() } catch {}
        probeHandle.cleanup()
        probeHandle = null
        logger.warn(
          'Downloader',
          `[DirectDownloader] 直链预检返回 HTTP ${checkRes.status} (host=${parseUrlHost(probeUrl)}, headers=${JSON.stringify(Object.keys(activeHeaders))})，尝试刷新会话并重取网盘直链...`
        )
        const refreshed = await ensurePanLinkRefreshed(true)
        if (refreshed) continue
        logger.error(
          'Downloader',
          `[DirectDownloader] 直链预检失败: status=${checkRes.status}, host=${parseUrlHost(probeUrl)}, headers=${JSON.stringify(Object.keys(activeHeaders))}`
        )
        break
      } else {
        try { await checkRes.body?.cancel?.() } catch {}
        if (AUTH_STATUS_CODES.has(checkRes.status)) {
          logger.error(
            'Downloader',
            `[DirectDownloader] 直链预检失败: status=${checkRes.status}, host=${parseUrlHost(probeUrl)}, headers=${JSON.stringify(Object.keys(activeHeaders))}`
          )
        }
        break
      }
    } catch (e: any) {
      if (abortController.signal.aborted) {
        throw e?.name === 'AbortError' ? e : new DOMException('User aborted download', 'AbortError')
      }
      logger.info('Downloader', `[DirectDownloader] Range 探测未响应: ${e.message}`)
      const pType = (cmd.panContext?.panType || '').toLowerCase()
      if (
        totalBytes > 0 &&
        (pType === 'quark' ||
          pType === 'uc' ||
          probeUrl.includes('quark') ||
          probeUrl.includes('uc.cn') ||
          (cmd.referer && (cmd.referer.includes('quark') || cmd.referer.includes('uc.cn'))))
      ) {
        isRangeSupported = true
      }
      break
    } finally {
      if (probeHandle && !transferToStream) {
        probeHandle.cleanup()
      }
    }
  }

  const cleanupInitialHandle = async () => {
    if (initialFullResponseHandle) {
      try { await initialFullResponseHandle.response?.body?.cancel?.() } catch {}
      initialFullResponseHandle.cleanup()
      initialFullResponseHandle = null
    }
  }

  if (fs.existsSync(savePath) && !fs.existsSync(progressPath) && totalBytes > 0) {
    try {
      const stat = fs.statSync(savePath)
      if (stat.size >= totalBytes) {
        await cleanupInitialHandle()
        logger.info('Downloader', `[DirectDownloader] 目标文件已完整存在 (${stat.size} >= ${totalBytes})，直接跳过下载`)
        return { filePath: savePath, fileSize: stat.size }
      }
    } catch {}
  }

  if (isRangeSupported && totalBytes > 512 * 1024) {
    await cleanupInitialHandle()

    const profile = resolveConcurrencyProfile(activeUrl, cmd.referer, cmd.panContext?.panType)
    const sliceSize = computeOptimalChunkSize(totalBytes, profile.initial)
    const completedRanges = parseVeloraProgressFile(rawSavedProgress, totalBytes)
    const scheduler = new DynamicRangeScheduler(totalBytes, sliceSize, completedRanges)
    const initialCompletedBytes = scheduler.getCompletedBytes()

    if (scheduler.isAllComplete()) {
      if (fs.existsSync(progressPath)) {
        try { await fs.promises.unlink(progressPath) } catch {}
      }
      const finalFileSize = fs.existsSync(savePath) ? fs.statSync(savePath).size : totalBytes
      return { filePath: savePath, fileSize: finalFileSize }
    }

    const aimdEvalIntervalMs = 4000
    const loopStartTime = Date.now()
    const aimd = new AdaptiveConcurrencyController(profile, {
      evalIntervalMs: aimdEvalIntervalMs,
      initialTime: loopStartTime
    })
    const initConcurrency = Math.min(profile.initial, Math.max(1, scheduler.getPendingCount()))
    logger.info(
      'Downloader',
      `[DirectDownloader] 启用动态 Range 加速 (${(sliceSize / 1024 / 1024).toFixed(2)}MB/片, 已落盘 ${(initialCompletedBytes / 1024 / 1024).toFixed(2)}MB, 初始 ${initConcurrency} 并发, 上限 ${profile.max}, CDN节点=${nodePool.size()})`
    )

    const fileExists = fs.existsSync(savePath)
    if (fileExists) {
      try {
        const stats = fs.statSync(savePath)
        if (stats.size > totalBytes) {
          logger.info('Downloader', `[DirectDownloader] 续传旧文件过大，截断为 ${totalBytes}`)
          await fs.promises.truncate(savePath, totalBytes)
        }
      } catch {}
    }

    let fileHandle: fs.promises.FileHandle
    try {
      fileHandle = await fs.promises.open(savePath, fileExists ? 'r+' : 'w')
    } catch (err: any) {
      if (err.code === 'ENOENT') {
        fileHandle = await fs.promises.open(savePath, 'w')
      } else {
        throw err
      }
    }

    let pendingDiskWriteBytes = 0
    let workerInFlightBytes = 0
    let lastReportTime = Date.now()
    let lastReportBytes = initialCompletedBytes
    let lastSpeedBps = 0
    let lastProgressSaveTime = Date.now()
    let progressDirty = false
    let progressWritePromise: Promise<void> | null = null
    let diskWriteError: Error | null = null
    let fatalWorkerError: Error | null = null
    const activeWritePromises = new Set<Promise<void>>()
    const activeWorkers = new Set<Promise<void>>()

    const getTotalReceivedBytes = () =>
      Math.min(totalBytes, scheduler.getCompletedBytes() + workerInFlightBytes + pendingDiskWriteBytes)

    const saveProgressFile = async (force = false): Promise<void> => {
      if (!progressDirty && !force) return
      const now = Date.now()
      if (!force && now - lastProgressSaveTime < 1000) return
      if (progressWritePromise && !force) return
      if (progressWritePromise && force) {
        await progressWritePromise.catch(() => {})
      }
      lastProgressSaveTime = now
      progressDirty = false
      const snapshot = JSON.stringify(scheduler.serializeProgress())
      const p = fs.promises
        .writeFile(progressPath, snapshot)
        .catch(() => {})
        .finally(() => {
          if (progressWritePromise === p) progressWritePromise = null
        })
      progressWritePromise = p
      if (force) await p
    }

    let poolSettled = false
    let resolvePool!: () => void
    let rejectPool!: (err: any) => void
    const poolDonePromise = new Promise<void>((resolve, reject) => {
      resolvePool = resolve
      rejectPool = reject
    })

    const settlePoolSuccess = () => {
      if (poolSettled) return
      poolSettled = true
      resolvePool()
    }

    const settlePoolError = (err: any) => {
      if (poolSettled) return
      poolSettled = true
      rejectPool(err)
    }

    let spawnWorkersUpTo: (desiredCount: number) => void = () => {}

    let aimdWindowStartTime = loopStartTime
    let aimdWindowStartBytes = initialCompletedBytes
    let lastAimdAvgBps = 0

    const triggerThrottleBackoff = (now = Date.now()) => {
      aimd.onThrottleSignal(now)
      aimdWindowStartTime = now
      aimdWindowStartBytes = getTotalReceivedBytes()
    }

    const maybeReportAndEvaluate = (forceReport = false) => {
      const now = Date.now()
      if (!forceReport && now - lastReportTime <= 400) return
      const receivedNow = getTotalReceivedBytes()
      const dt = Math.max(1, now - lastReportTime)
      const speed = Math.max(0, ((receivedNow - lastReportBytes) / dt) * 1000)
      lastSpeedBps = speed
      lastReportTime = now
      lastReportBytes = receivedNow

      host.sendProgress({
        id,
        totalBytes,
        receivedBytes: receivedNow,
        speed: isNaN(speed) ? 0 : speed,
        status: 'downloading',
        errorMsg: ''
      })

      if (!fatalWorkerError && !abortController.signal.aborted) {
        const winDt = now - aimdWindowStartTime
        if (winDt >= aimdEvalIntervalMs) {
          const aimdAvgBps = Math.max(
            0,
            ((receivedNow - aimdWindowStartBytes) * 1000) / Math.max(1, winDt)
          )
          lastAimdAvgBps = aimdAvgBps
          aimdWindowStartTime = now
          aimdWindowStartBytes = receivedNow

          const hasWork = scheduler.hasAvailableWork()
          const nextTarget = aimd.evaluate(now, aimdAvgBps, activeWorkers.size, hasWork)
          if (nextTarget > activeWorkers.size && hasWork) {
            spawnWorkersUpTo(nextTarget)
          }
        }
      }
    }

    const downloadTaskChunk = async (task: ActiveRangeTask): Promise<void> => {
      const allocLen = task.end - task.start + 1
      const chunkBuf = Buffer.allocUnsafe(allocLen)
      let writeOffset = 0
      let attempts = 0
      let panRefreshCount = 0
      let authErrCount = 0
      let preemptCount = 0
      let preferredExcludeSourceUrl: string | undefined
      let success = false
      const maxAttempts = 5
      const maxTransientAttempts = 30

      const releaseBufferedBytes = () => {
        if (writeOffset > 0) {
          workerInFlightBytes = Math.max(0, workerInFlightBytes - writeOffset)
          writeOffset = 0
        }
      }

      const commitChunkToDisk = (finalEnd: number) => {
        // 网络收包完毕，精确截断并异步并发落盘
        const finalLen = finalEnd - task.start + 1
        const commitSlice = finalLen === chunkBuf.length ? chunkBuf : chunkBuf.subarray(0, finalLen)
        workerInFlightBytes = Math.max(0, workerInFlightBytes - writeOffset)
        writeOffset = 0
        pendingDiskWriteBytes += finalLen

        const wp = (async () => {
          try {
            await writeBufferFully(fileHandle, commitSlice, task.start)
            scheduler.markCompleted(task.id, task.start, finalEnd)
            progressDirty = true
            saveProgressFile(false)
          } catch (writeErr: any) {
            diskWriteError = writeErr
            abortController.abort(writeErr)
          } finally {
            pendingDiskWriteBytes = Math.max(0, pendingDiskWriteBytes - finalLen)
          }
        })().finally(() => {
          activeWritePromises.delete(wp)
        })
        activeWritePromises.add(wp)

        maybeReportAndEvaluate(scheduler.getPendingCount() === 0 && scheduler.getInFlightCount() <= 1)
      }

      const waitRetryDelay = async (ms: number): Promise<void> => {
        try {
          await sleepWithAbort(ms, abortController.signal)
        } catch (sleepErr) {
          releaseBufferedBytes()
          throw sleepErr
        }
      }

      while (!success) {
        if (abortController.signal.aborted) {
          releaseBufferedBytes()
          throw new DOMException('User aborted download', 'AbortError')
        }

        const currentTargetEnd = task.end
        if (writeOffset >= currentTargetEnd - task.start + 1) {
          commitChunkToDisk(currentTargetEnd)
          success = true
          break
        }

        const node = nodePool.pickNode(Date.now(), preferredExcludeSourceUrl)
        preferredExcludeSourceUrl = undefined
        let handle: ManagedFetchHandle | null = null
        let slowPreempted = false
        let reqDownloadedBytes = 0
        let sampleReportedBytes = 0
        const connStartTime = Date.now()
        const reqLinkVersion = panLinkVersion

        try {
          const reqStart = task.start + writeOffset
          const baseReqHeaders = buildHeaders(node.sourceUrl)
          const reqHeaders = node.stripCredentials
            ? sanitizeOutboundHeaders(baseReqHeaders, true)
            : { ...baseReqHeaders }
          reqHeaders['Range'] = `bytes=${reqStart}-${currentTargetEnd}`

          handle = await fetchWithManagedTimeout(
            node.requestUrl,
            {
              headers: reqHeaders,
              signal: abortController.signal as any
            },
            20000
          )
          const chunkRes = handle.response

          if (AUTH_STATUS_CODES.has(chunkRes.status)) {
            try { await chunkRes.body?.cancel?.() } catch {}
            const evicted = nodePool.evictResolvedUrl(node.sourceUrl)
            if (evicted) {
              continue
            }
            if (reqLinkVersion !== panLinkVersion) {
              continue
            }
            nodePool.reportError(node.sourceUrl, chunkRes.status, Date.now())
            if (chunkRes.status === 403 && activeWorkers.size > profile.min) {
              triggerThrottleBackoff(Date.now())
            }
            authErrCount++
            if (nodePool.size() > 1 && authErrCount < nodePool.size()) {
              preferredExcludeSourceUrl = node.sourceUrl
              continue
            }
            if (cmd.panContext && panRefreshCount < 2) {
              panRefreshCount++
              authErrCount = 0
              const refreshed = await ensurePanLinkRefreshed(true)
              if (refreshed) continue
            }
            throw new Error(`HTTP ${chunkRes.status}`)
          }

          if (THROTTLE_STATUS_CODES.has(chunkRes.status)) {
            try { await chunkRes.body?.cancel?.() } catch {}
            nodePool.reportError(node.sourceUrl, chunkRes.status, Date.now())
            triggerThrottleBackoff(Date.now())
            preferredExcludeSourceUrl = node.sourceUrl
            throw new Error(`HTTP ${chunkRes.status}`)
          }

          const isValidRangeRes =
            chunkRes.status === 206 ||
            (chunkRes.status === 200 && reqStart === 0 && totalBytes === currentTargetEnd - task.start + 1)
          if (!isValidRangeRes) {
            try { await chunkRes.body?.cancel?.() } catch {}
            if (chunkRes.status >= 500) {
              nodePool.reportError(node.sourceUrl, chunkRes.status, Date.now())
            }
            throw new Error(`HTTP ${chunkRes.status}`)
          }

          if (chunkRes.status === 206) {
            const cr = chunkRes.headers?.get?.('content-range')
            const crMatch = cr ? cr.match(/bytes\s+(\d+)-(\d+)/i) : null
            if (crMatch && Number(crMatch[1]) !== reqStart) {
              try { await chunkRes.body?.cancel?.() } catch {}
              throw new Error(`分块 ${task.id} Range 起始偏移不匹配 (${crMatch[1]} != ${reqStart})`)
            }
          }

          const meta = (chunkRes as any).__veloraFetchMeta
          if (meta?.finalUrl && meta.finalUrl !== node.sourceUrl) {
            nodePool.setResolvedUrl(node.sourceUrl, meta.finalUrl, Boolean(meta.strippedCredentials))
          }

          if (!chunkRes.body) throw new Error('No response body')

          const reader = chunkRes.body.getReader()
          handle.resetIdleTimeout(25000)
          let windowStartTime = connStartTime
          let windowBytes = 0

          while (true) {
            const { done, value } = await reader.read()
            if (done) break
            handle.resetIdleTimeout(25000)
            if (abortController.signal.aborted) {
              try { await reader.cancel() } catch {}
              throw new DOMException('User aborted download', 'AbortError')
            }

            const currentEnd = task.end
            const activeExpectedLen = currentEnd - task.start + 1
            if (writeOffset >= activeExpectedLen) {
              try { await reader.cancel() } catch {}
              break
            }
            if (!value || value.byteLength === 0) continue

            const remainingNeeded = activeExpectedLen - writeOffset
            const wasSplitShrink = activeExpectedLen < allocLen
            if (!wasSplitShrink && value.byteLength > remainingNeeded) {
              try { await reader.cancel() } catch {}
              throw new Error(
                `分块 ${task.id} 返回字节数超出预期 (${writeOffset + value.byteLength} > ${activeExpectedLen})`
              )
            }

            const copyLen = Math.min(value.byteLength, remainingNeeded)
            Buffer.from(value.buffer, value.byteOffset, copyLen).copy(chunkBuf, writeOffset)
            writeOffset += copyLen
            reqDownloadedBytes += copyLen
            windowBytes += copyLen
            workerInFlightBytes += copyLen
            scheduler.updateProgress(task.id, task.start + writeOffset)

            maybeReportAndEvaluate(false)

            if (wasSplitShrink && writeOffset >= activeExpectedLen) {
              try { await reader.cancel() } catch {}
              break
            }

            const now = Date.now()
            if (now - windowStartTime >= 5000) {
              const winDt = Math.max(1, now - windowStartTime)
              const windowBps = (windowBytes * 1000) / winDt
              windowStartTime = now
              windowBytes = 0
              scheduler.updateProgress(task.id, task.start + writeOffset, windowBps)
              const recentDelta = reqDownloadedBytes - sampleReportedBytes
              if (recentDelta > 0) {
                nodePool.reportSample(node.sourceUrl, recentDelta, winDt)
                sampleReportedBytes = reqDownloadedBytes
              }

              const currentRemaining = task.end - (task.start + writeOffset) + 1
              const isMultiCdn = nodePool.size() > 1
              const minElapsedMs = isMultiCdn ? 12000 : 15000
              const maxPreempts = isMultiCdn ? 4 : 2
              if (
                now - connStartTime >= minElapsedMs &&
                currentRemaining > 128 * 1024 &&
                preemptCount < maxPreempts
              ) {
                let floorBps = 4 * 1024
                if (isMultiCdn) {
                  const taskBps = lastAimdAvgBps || lastSpeedBps || host.getTaskSpeed(id)
                  const avgPerConn = taskBps > 0 ? taskBps / Math.max(1, activeWorkers.size) : 0
                  floorBps = Math.max(12 * 1024, avgPerConn * 0.45)
                }
                if (windowBps < floorBps) {
                  preemptCount++
                  slowPreempted = true
                  if (isMultiCdn) {
                    preferredExcludeSourceUrl = node.sourceUrl
                  }
                  try { await reader.cancel() } catch {}
                  break
                }
              }
            }
          }

          if (slowPreempted) {
            continue
          }

          if (handle.isTimedOut() && !abortController.signal.aborted) {
            throw new Error(`分块 ${task.id} 流读取超时`)
          }

          const finalEnd = task.end
          const finalLen = finalEnd - task.start + 1
          if (writeOffset < finalLen) {
            throw new Error(`分块 ${task.id} 数据不完整 (${writeOffset}/${finalLen} 字节, 剩余 ${finalLen - writeOffset})`)
          }

          const remainingSample = reqDownloadedBytes - sampleReportedBytes
          if (remainingSample > 0) {
            nodePool.reportSample(node.sourceUrl, remainingSample, Math.max(1, Date.now() - windowStartTime))
          }

          commitChunkToDisk(finalEnd)
          success = true
        } catch (err: any) {
          if (abortController.signal.aborted) {
            releaseBufferedBytes()
            throw err?.name === 'AbortError' ? err : new DOMException('User aborted download', 'AbortError')
          }
          const retryableErr =
            err?.name === 'AbortError' || handle?.isTimedOut()
              ? new Error(err?.message || `分块 ${task.id} 请求中断，准备重试`)
              : err
          const statusMatch = String(retryableErr?.message || '').match(/\bHTTP\s+(\d{3})\b/i)
          const statusCode = statusMatch ? parseInt(statusMatch[1], 10) : undefined
          nodePool.reportError(node.sourceUrl, statusCode, Date.now())
          attempts++

          if (isTransientNetworkError(retryableErr) || err?.name === 'AbortError') {
            if (attempts >= maxTransientAttempts) {
              releaseBufferedBytes()
              logger.error(
                'Downloader',
                `[DirectDownloader] 分块 ${task.id} 连续重试 ${maxTransientAttempts} 次均失败: ${retryableErr.message}`
              )
              throw new Error(`分块 ${task.id} 下载失败 (已重试 ${maxTransientAttempts} 次: ${retryableErr.message})`)
            }
            const friendlyMsg = formatTransientErrorMessage(retryableErr)
            logger.warn(
              'Downloader',
              `[DirectDownloader] 分块 ${task.id} 遭遇网络波动 (保留已收 ${writeOffset} 字节)，正在自动续传重试 (第 ${attempts} 次): ${retryableErr.message}`
            )
            host.sendProgress({
              id,
              totalBytes,
              receivedBytes: getTotalReceivedBytes(),
              speed: 0,
              status: 'downloading',
              errorMsg: `正在重试: ${friendlyMsg}`
            })
          } else {
            if (attempts >= maxAttempts) {
              releaseBufferedBytes()
              logger.error(
                'Downloader',
                `[DirectDownloader] 分块 ${task.id} 连续重试 ${maxAttempts} 次均失败: ${retryableErr.message}`
              )
              throw new Error(`分块 ${task.id} 下载失败 (${retryableErr.message})`)
            }
          }
          await waitRetryDelay(getTransientRetryDelay(attempts, retryableErr))
        } finally {
          nodePool.releaseNode(node.sourceUrl)
          handle?.cleanup()
        }
      }
    }

    const runWorker = async (): Promise<void> => {
      while (true) {
        if (abortController.signal.aborted || fatalWorkerError) break
        if (activeWorkers.size > aimd.getTarget()) break

        while (pendingDiskWriteBytes + workerInFlightBytes >= maxMemoryBytes * 1.5 && activeWritePromises.size > 0) {
          if (abortController.signal.aborted || fatalWorkerError) {
            throw new DOMException('User aborted download', 'AbortError')
          }
          await new Promise(r => setTimeout(r, 40))
        }

        const task = scheduler.acquireNext(Date.now())
        if (!task) break

        try {
          await downloadTaskChunk(task)
        } catch (err) {
          scheduler.requeueFailed(task.id)
          throw err
        }
      }
    }

    spawnWorkersUpTo = (desiredCount: number): void => {
      const capped = Math.max(1, Math.min(profile.max, desiredCount))
      while (activeWorkers.size < capped && scheduler.hasAvailableWork() && !fatalWorkerError && !abortController.signal.aborted) {
        const wp: Promise<void> = runWorker()
          .catch((err: any) => {
            if (!fatalWorkerError) {
              fatalWorkerError = err
            }
            if (!abortController.signal.aborted) {
              abortController.abort(err)
            }
            settlePoolError(err)
          })
          .finally(() => {
            activeWorkers.delete(wp)
            if (activeWorkers.size === 0) {
              if (!fatalWorkerError && !abortController.signal.aborted && scheduler.hasAvailableWork()) {
                spawnWorkersUpTo(Math.max(1, aimd.getTarget()))
              } else if (fatalWorkerError) {
                settlePoolError(fatalWorkerError)
              } else {
                settlePoolSuccess()
              }
            }
          })
        activeWorkers.add(wp)
      }
    }

    spawnWorkersUpTo(initConcurrency)
    if (activeWorkers.size === 0) {
      settlePoolSuccess()
    }

    try {
      await poolDonePromise
      await Promise.allSettled(Array.from(activeWritePromises))
      await saveProgressFile(true)
      await fileHandle.close()

      if (diskWriteError) {
        throw diskWriteError
      }
      if (fatalWorkerError) {
        throw fatalWorkerError
      }
      if (!scheduler.isAllComplete()) {
        throw new Error(
          `分块未全部完成写入: ${(scheduler.getCompletedBytes() / 1024 / 1024).toFixed(2)}/${(totalBytes / 1024 / 1024).toFixed(2)}MB`
        )
      }

      if (fs.existsSync(progressPath)) {
        try { await fs.promises.unlink(progressPath) } catch {}
      }

      const finalFileSize = fs.existsSync(savePath) ? fs.statSync(savePath).size : totalBytes
      logger.info(
        'Downloader',
        `[DirectDownloader] 动态 Range 下载完成: ${savePath}，大小: ${finalFileSize}`
      )
      return {
        filePath: savePath,
        fileSize: finalFileSize
      }
    } catch (err: any) {
      await Promise.allSettled(Array.from(activeWorkers))
      await Promise.allSettled(Array.from(activeWritePromises))
      await saveProgressFile(true)
      try { await fileHandle.close() } catch {}
      if (diskWriteError) {
        throw diskWriteError
      }
      if (err?.name === 'AbortError' || abortController.signal.aborted) {
        const savedBytes = scheduler.getCompletedBytes()
        const pauseErr: any = Object.assign(new Error('User aborted download'), {
          name: 'AbortError',
          savedBytes
        })
        throw pauseErr
      }
      throw err
    }
  }

  // 3. 不支持 Range 或小文件：单线程流式下载（优先复用 200 OK 预检流，异步 write 落盘）
  let singleStreamAttempts = 0
  const maxSingleStreamAttempts = 30
  let panRefreshCount = 0
  let receivedBytes = startBytes
  let finalTotalBytes = totalBytes

  while (true) {
    if (abortController.signal.aborted) {
      await cleanupInitialHandle()
      throw new DOMException('User aborted download', 'AbortError')
    }

    let handle: ManagedFetchHandle | null = null
    let fileHandle: fs.promises.FileHandle | null = null
    try {
      if (initialFullResponseHandle && receivedBytes === 0) {
        handle = initialFullResponseHandle
        initialFullResponseHandle = null
      } else {
        await cleanupInitialHandle()
        const streamHeaders = { ...activeHeaders }
        if (receivedBytes > 0) {
          streamHeaders['Range'] = `bytes=${receivedBytes}-`
        }
        handle = await fetchWithManagedTimeout(
          activeUrl,
          { headers: streamHeaders, signal: abortController.signal as any },
          20000
        )
      }

      const response = handle.response
      if (AUTH_STATUS_CODES.has(response.status) && cmd.panContext && panRefreshCount < 2) {
        try { await response.body?.cancel?.() } catch {}
        handle.cleanup()
        handle = null
        panRefreshCount++
        const refreshed = await ensurePanLinkRefreshed()
        if (refreshed) continue
      }

      if (!response.ok && response.status !== 206) {
        try { await response.body?.cancel?.() } catch {}
        throw new Error(`HTTP ${response.status} ${response.statusText}`)
      }

      let flags = 'a'
      if (receivedBytes === 0) {
        flags = 'w'
      } else if (response.status === 200 && receivedBytes > 0) {
        flags = 'w'
        receivedBytes = 0
      }

      const contentLength = response.headers.get('content-length')
      if (contentLength && finalTotalBytes === 0) {
        finalTotalBytes = parseInt(contentLength, 10) + (response.status === 206 ? receivedBytes : 0)
      }

      fileHandle = await fs.promises.open(savePath, flags)
      host.sendProgress({
        id,
        totalBytes: finalTotalBytes,
        receivedBytes,
        speed: 0,
        status: 'downloading',
        errorMsg: ''
      })

      if (!response.body) throw new Error('No response body')
      const reader = response.body.getReader()
      handle.resetIdleTimeout(30000)

      let lastReportTime = Date.now()
      let lastReportBytes = receivedBytes
      let memoryChunks: Buffer[] = []
      let memoryChunkBytes = 0
      const flushLimit = Math.min(maxMemoryBytes, 8 * 1024 * 1024)

      const flushStreamBuffer = async () => {
        if (memoryChunks.length > 0 && fileHandle) {
          const combined = memoryChunks.length === 1 ? memoryChunks[0] : Buffer.concat(memoryChunks)
          memoryChunks = []
          memoryChunkBytes = 0
          await writeBufferFully(fileHandle, combined)
        }
      }

      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        handle.resetIdleTimeout(30000)
        if (abortController.signal.aborted) {
          try { await reader.cancel() } catch {}
          await flushStreamBuffer()
          throw new DOMException('User aborted download', 'AbortError')
        }
        if (!value || value.byteLength === 0) continue

        const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
        receivedBytes += buf.length
        memoryChunks.push(buf)
        memoryChunkBytes += buf.length

        if (memoryChunkBytes >= flushLimit) {
          await flushStreamBuffer()
        }

        const now = Date.now()
        if (now - lastReportTime > 400) {
          const dt = Math.max(1, now - lastReportTime)
          const speed = ((receivedBytes - lastReportBytes) / dt) * 1000
          host.sendProgress({
            id,
            receivedBytes,
            totalBytes: finalTotalBytes,
            speed,
            status: 'downloading',
            errorMsg: ''
          })
          lastReportTime = now
          lastReportBytes = receivedBytes
        }
      }

      if (handle.isTimedOut() && !abortController.signal.aborted) {
        await flushStreamBuffer()
        throw new Error('单流读取空闲超时')
      }

      await flushStreamBuffer()
      await fileHandle.close()
      fileHandle = null
      break
    } catch (err: any) {
      if (fileHandle) {
        try { await fileHandle.close() } catch {}
        fileHandle = null
      }
      if (abortController.signal.aborted) {
        const savedBytes = fs.existsSync(savePath) ? fs.statSync(savePath).size : receivedBytes
        const pauseErr: any = Object.assign(new Error('User aborted download'), {
          name: 'AbortError',
          savedBytes
        })
        throw pauseErr
      }
      const retryableErr =
        err?.name === 'AbortError' || handle?.isTimedOut()
          ? new Error(err?.message || '单流连接意外中断，准备重试')
          : err
      singleStreamAttempts++
      if (isTransientNetworkError(retryableErr) || err?.name === 'AbortError') {
        if (singleStreamAttempts >= maxSingleStreamAttempts) {
          logger.error('Downloader', `[DirectDownloader] 单流下载连续重试 ${maxSingleStreamAttempts} 次均失败: ${retryableErr.message}`)
          throw new Error(`单流下载失败 (已重试 ${maxSingleStreamAttempts} 次: ${retryableErr.message})`)
        }
        const friendlyMsg = formatTransientErrorMessage(retryableErr)
        logger.warn('Downloader', `[DirectDownloader] 单流下载遭遇网络波动，正在后台自动重试 (第 ${singleStreamAttempts} 次): ${retryableErr.message}`)
        host.sendProgress({
          id,
          totalBytes: finalTotalBytes,
          receivedBytes,
          speed: 0,
          status: 'downloading',
          errorMsg: `正在重试: ${friendlyMsg}`
        })
        await new Promise(r => setTimeout(r, getTransientRetryDelay(singleStreamAttempts, retryableErr)))
      } else {
        logger.error('Downloader', `[DirectDownloader] 单流下载遇到非瞬态错误: ${retryableErr.message}`)
        throw retryableErr
      }
    } finally {
      handle?.cleanup()
    }
  }

  const finalFileSize = fs.existsSync(savePath) ? fs.statSync(savePath).size : receivedBytes
  logger.info('Downloader', `[DirectDownloader] 单文件流式下载完成: ${savePath}，大小: ${finalFileSize}`)
  return {
    filePath: savePath,
    fileSize: finalFileSize
  }
}
