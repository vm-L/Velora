export interface ConcurrencyProfile {
  initial: number
  min: number
  max: number
  rampStep: number
}

export interface AdaptiveConcurrencyOptions {
  evalIntervalMs?: number
  throttleCooldownMs?: number
  reprobeCooldownMs?: number
  minGainRatio?: number
  initialTime?: number
}

export interface DynamicRangeSchedulerOptions {
  minSplitRemaining?: number
  minHalfBytes?: number
  maxSplitsPerTask?: number
}

export interface ActiveRangeTask {
  id: number
  start: number
  end: number
  currentOffset: number
  startedAt: number
  ewmaBps: number
  splitCount: number
}

export interface VeloraProgressV2 {
  version: 2
  totalBytes: number
  completedRanges: Array<[number, number]>
}

export interface CdnPickResult {
  sourceUrl: string
  requestUrl: string
  stripCredentials: boolean
}

interface CdnNodeState {
  sourceUrl: string
  resolvedUrl: string | null
  stripCredentials: boolean
  ewmaBps: number
  samples: number
  activeConns: number
  consecutiveErrors: number
  cooldownUntil: number
}

const DEFAULT_FALLBACK_BPS = 256 * 1024
const ALIGN_STEP_BYTES = 4096
const THROTTLE_ERROR_CODES = new Set([403, 429, 500, 502, 503, 504])

function extractLowerHost(rawUrl?: string): string {
  if (!rawUrl) return ''
  try {
    return new URL(rawUrl).hostname.toLowerCase()
  } catch {
    return String(rawUrl).toLowerCase()
  }
}

/**
 * 按网盘类型优先、URL/Referer 主机兜底匹配并发上下限与 AIMD 步进配置
 */
export function resolveConcurrencyProfile(
  urlStr: string,
  referer?: string,
  panType?: string
): ConcurrencyProfile {
  const normalizedType = String(panType || '').trim().toLowerCase()
  if (normalizedType) {
    if (normalizedType === 'quark' || normalizedType === 'uc') {
      return { initial: 32, min: 8, max: 64, rampStep: 8 }
    }
    if (normalizedType === 'baidu') {
      return { initial: 16, min: 6, max: 32, rampStep: 4 }
    }
    if (normalizedType === '123pan' || normalizedType === '115' || normalizedType === '139') {
      return { initial: 16, min: 6, max: 32, rampStep: 4 }
    }
    if (normalizedType === 'xunlei') {
      return { initial: 8, min: 4, max: 16, rampStep: 2 }
    }
    return { initial: 16, min: 4, max: 32, rampStep: 4 }
  }

  const host = extractLowerHost(urlStr)
  const refHost = extractLowerHost(referer)
  const combined = `${host} ${refHost}`

  if (
    combined.includes('quark') ||
    combined.includes('alyp') ||
    combined.includes('clouddrive') ||
    combined.includes('uc.cn')
  ) {
    return { initial: 32, min: 8, max: 64, rampStep: 8 }
  }
  if (combined.includes('baidu') || combined.includes('baidupcs')) {
    return { initial: 16, min: 6, max: 32, rampStep: 4 }
  }
  if (
    combined.includes('123pan') ||
    combined.includes('123865') ||
    combined.includes('123684') ||
    combined.includes('123912') ||
    combined.includes('115') ||
    combined.includes('115cdn') ||
    combined.includes('mcloud.139') ||
    combined.includes('139.com')
  ) {
    return { initial: 16, min: 6, max: 32, rampStep: 4 }
  }
  if (combined.includes('xunlei') || combined.includes('sandai.net')) {
    return { initial: 8, min: 4, max: 16, rampStep: 2 }
  }
  return { initial: 16, min: 4, max: 32, rampStep: 4 }
}

/**
 * 多 CDN 候选节点池：支持 302 落地 URL 缓存/驱逐、吞吐量 EWMA 加权分发与异常冷却
 */
export class CdnNodePool {
  private nodes: Map<string, CdnNodeState> = new Map()
  private orderedUrls: string[] = []

  constructor(urls: string[]) {
    this.replaceUrls(urls)
  }

  replaceUrls(urls: string[]): void {
    this.nodes.clear()
    this.orderedUrls = []
    for (const raw of urls || []) {
      const trimmed = typeof raw === 'string' ? raw.trim() : ''
      if (!trimmed || this.nodes.has(trimmed)) continue
      this.orderedUrls.push(trimmed)
      this.nodes.set(trimmed, {
        sourceUrl: trimmed,
        resolvedUrl: null,
        stripCredentials: false,
        ewmaBps: 0,
        samples: 0,
        activeConns: 0,
        consecutiveErrors: 0,
        cooldownUntil: 0
      })
    }
  }

  size(): number {
    return this.orderedUrls.length
  }

  setResolvedUrl(sourceUrl: string, finalUrl: string, stripCredentials: boolean): void {
    const node = this.nodes.get(sourceUrl)
    if (!node || !finalUrl) return
    node.resolvedUrl = finalUrl
    node.stripCredentials = Boolean(stripCredentials)
  }

  evictResolvedUrl(sourceUrl: string): boolean {
    const node = this.nodes.get(sourceUrl)
    if (!node || !node.resolvedUrl) return false
    node.resolvedUrl = null
    node.stripCredentials = false
    return true
  }

  pickNode(now = Date.now(), excludeSourceUrl?: string): CdnPickResult {
    const allNodes = this.orderedUrls.map((u) => this.nodes.get(u)!).filter(Boolean)
    if (allNodes.length === 0) {
      return { sourceUrl: '', requestUrl: '', stripCredentials: false }
    }

    const available = allNodes.filter((n) => n.cooldownUntil <= now)
    let chosen: CdnNodeState

    if (available.length > 0) {
      const nonExcluded = excludeSourceUrl
        ? available.filter((n) => n.sourceUrl !== excludeSourceUrl)
        : available
      const pool = nonExcluded.length > 0 ? nonExcluded : available

      const unprobedIdle = pool.find((n) => n.samples === 0 && n.activeConns === 0)
      if (unprobedIdle) {
        chosen = unprobedIdle
      } else {
        const measured = allNodes.filter((n) => n.samples > 0 && n.ewmaBps > 0)
        const globalMeanBps =
          measured.length > 0
            ? measured.reduce((sum, n) => sum + n.ewmaBps, 0) / measured.length
            : DEFAULT_FALLBACK_BPS

        chosen = pool[0]
        let bestScore = -1
        for (const candidate of pool) {
          const baseBps = candidate.ewmaBps > 0 ? candidate.ewmaBps : globalMeanBps
          const score = baseBps / (candidate.activeConns + 1)
          if (score > bestScore + 1e-6) {
            bestScore = score
            chosen = candidate
          } else if (Math.abs(score - bestScore) <= 1e-6 && candidate.activeConns < chosen.activeConns) {
            chosen = candidate
          }
        }
      }
    } else {
      const nonExcludedAll = excludeSourceUrl
        ? allNodes.filter((n) => n.sourceUrl !== excludeSourceUrl)
        : allNodes
      const fallbackPool = nonExcludedAll.length > 0 ? nonExcludedAll : allNodes
      chosen = fallbackPool[0]
      for (const candidate of fallbackPool) {
        if (candidate.cooldownUntil < chosen.cooldownUntil) {
          chosen = candidate
        }
      }
    }

    chosen.activeConns++
    return {
      sourceUrl: chosen.sourceUrl,
      requestUrl: chosen.resolvedUrl || chosen.sourceUrl,
      stripCredentials: chosen.resolvedUrl ? chosen.stripCredentials : false
    }
  }

  releaseNode(sourceUrl: string): void {
    const node = this.nodes.get(sourceUrl)
    if (!node) return
    node.activeConns = Math.max(0, node.activeConns - 1)
  }

  reportSample(sourceUrl: string, bytes: number, durationMs: number): void {
    const node = this.nodes.get(sourceUrl)
    if (!node || bytes <= 0 || durationMs <= 0) return
    const bps = (bytes * 1000) / Math.max(1, durationMs)
    node.ewmaBps = node.samples === 0 ? bps : 0.35 * bps + 0.65 * node.ewmaBps
    node.samples++
    node.consecutiveErrors = 0
    node.cooldownUntil = 0
  }

  reportError(sourceUrl: string, statusCode?: number, now = Date.now()): void {
    const node = this.nodes.get(sourceUrl)
    if (!node) return
    node.consecutiveErrors++
    if ((statusCode && THROTTLE_ERROR_CODES.has(statusCode)) || node.consecutiveErrors >= 2) {
      node.cooldownUntil = now + Math.min(15000, 1500 * node.consecutiveErrors)
    }
  }
}

/**
 * 裁剪至 [0, totalBytes - 1] 并合并重叠或相邻的闭字节区间
 */
export function mergeByteRanges(
  ranges: Array<[number, number]>,
  totalBytes: number
): Array<[number, number]> {
  if (!totalBytes || totalBytes <= 0 || !Array.isArray(ranges) || ranges.length === 0) {
    return []
  }
  const maxByte = totalBytes - 1
  const valid: Array<[number, number]> = []
  for (const r of ranges) {
    if (!Array.isArray(r) || r.length < 2) continue
    const start = Math.max(0, Math.floor(Number(r[0])))
    const end = Math.min(maxByte, Math.floor(Number(r[1])))
    if (Number.isFinite(start) && Number.isFinite(end) && start <= end) {
      valid.push([start, end])
    }
  }
  if (valid.length === 0) return []
  valid.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const merged: Array<[number, number]> = [[valid[0][0], valid[0][1]]]
  for (let i = 1; i < valid.length; i++) {
    const cur = merged[merged.length - 1]
    const next = valid[i]
    if (next[0] <= cur[1] + 1) {
      if (next[1] > cur[1]) cur[1] = next[1]
    } else {
      merged.push([next[0], next[1]])
    }
  }
  return merged
}

/**
 * 解析 .velora 断点文件：原生读取 v2 区间格式，向下兼容旧版 v1 { chunkSize, completed }
 */
export function parseVeloraProgressFile(raw: any, totalBytes: number): Array<[number, number]> {
  if (!raw || typeof raw !== 'object' || totalBytes <= 0) return []
  if (raw.version === 2 && Array.isArray(raw.completedRanges)) {
    if (typeof raw.totalBytes === 'number' && raw.totalBytes > 0 && raw.totalBytes !== totalBytes) {
      return []
    }
    return mergeByteRanges(raw.completedRanges, totalBytes)
  }
  if (typeof raw.chunkSize === 'number' && raw.chunkSize > 0 && Array.isArray(raw.completed)) {
    const chunkSize = Math.floor(raw.chunkSize)
    const maxChunkIdx = Math.ceil(totalBytes / chunkSize)
    const ranges: Array<[number, number]> = []
    for (const rawIdx of raw.completed) {
      const idx = Number(rawIdx)
      if (!Number.isInteger(idx) || idx < 0 || idx >= maxChunkIdx) continue
      const start = idx * chunkSize
      const end = Math.min(totalBytes - 1, start + chunkSize - 1)
      ranges.push([start, end])
    }
    return mergeByteRanges(ranges, totalBytes)
  }
  return []
}

/**
 * 动态 Range 调度器：支持断点空洞切片、空闲 Worker 尾块动态拆分（Work Stealing）与原子缩界
 */
export class DynamicRangeScheduler {
  readonly totalBytes: number
  readonly initialSliceSize: number
  private readonly minSplitRemaining: number
  private readonly minHalfBytes: number
  private readonly maxSplitsPerTask: number

  private pending: Array<{ start: number; end: number }> = []
  private inFlight: Map<number, ActiveRangeTask> = new Map()
  private completedRanges: Array<[number, number]>
  private nextTaskId = 1

  constructor(
    totalBytes: number,
    initialSliceSize: number,
    completedRanges: Array<[number, number]> = [],
    options: DynamicRangeSchedulerOptions = {}
  ) {
    this.totalBytes = Math.max(0, Math.floor(totalBytes))
    this.initialSliceSize = Math.max(1, Math.floor(initialSliceSize))
    this.minSplitRemaining = Math.max(2, options.minSplitRemaining ?? 512 * 1024)
    this.minHalfBytes = Math.max(1, options.minHalfBytes ?? 256 * 1024)
    this.maxSplitsPerTask = Math.max(0, options.maxSplitsPerTask ?? 6)
    this.completedRanges = mergeByteRanges(completedRanges, this.totalBytes)

    if (this.totalBytes > 0) {
      let cursor = 0
      const maxByte = this.totalBytes - 1
      for (const [doneStart, doneEnd] of this.completedRanges) {
        if (cursor < doneStart) {
          this.enqueueGap(cursor, doneStart - 1)
        }
        cursor = Math.max(cursor, doneEnd + 1)
      }
      if (cursor <= maxByte) {
        this.enqueueGap(cursor, maxByte)
      }
    }
  }

  private enqueueGap(gapStart: number, gapEnd: number): void {
    let pos = gapStart
    while (pos <= gapEnd) {
      const sliceEnd = Math.min(gapEnd, pos + this.initialSliceSize - 1)
      this.pending.push({ start: pos, end: sliceEnd })
      pos = sliceEnd + 1
    }
  }

  private computeAlignedSplitStart(currentOffset: number, end: number): number | null {
    const remaining = end - currentOffset + 1
    if (remaining < this.minSplitRemaining) return null
    const mid = currentOffset + Math.floor(remaining / 2)
    let splitStart = Math.floor(mid / ALIGN_STEP_BYTES) * ALIGN_STEP_BYTES
    if (splitStart < currentOffset + this.minHalfBytes) {
      splitStart = Math.ceil(mid / ALIGN_STEP_BYTES) * ALIGN_STEP_BYTES
    }
    if (splitStart < currentOffset + this.minHalfBytes) {
      splitStart = currentOffset + this.minHalfBytes
    }
    if (end - splitStart + 1 < this.minHalfBytes || splitStart <= currentOffset) {
      return null
    }
    return splitStart
  }

  acquireNext(now = Date.now()): ActiveRangeTask | null {
    if (this.pending.length > 0) {
      const seg = this.pending.shift()!
      const task: ActiveRangeTask = {
        id: this.nextTaskId++,
        start: seg.start,
        end: seg.end,
        currentOffset: seg.start,
        startedAt: now,
        ewmaBps: 0,
        splitCount: 0
      }
      this.inFlight.set(task.id, task)
      return task
    }

    let bestVictim: ActiveRangeTask | null = null
    let bestSplitStart: number | null = null
    let bestEta = -1
    let bestRemaining = -1

    for (const candidate of Array.from(this.inFlight.values())) {
      if (candidate.splitCount >= this.maxSplitsPerTask) continue
      const remaining = candidate.end - candidate.currentOffset + 1
      if (remaining < this.minSplitRemaining) continue
      const splitStart = this.computeAlignedSplitStart(candidate.currentOffset, candidate.end)
      if (splitStart === null) continue

      const speedFloor = Math.max(candidate.ewmaBps || 0, 16 * 1024)
      const eta = remaining / speedFloor
      if (eta > bestEta + 1e-6 || (Math.abs(eta - bestEta) <= 1e-6 && remaining > bestRemaining)) {
        bestVictim = candidate
        bestSplitStart = splitStart
        bestEta = eta
        bestRemaining = remaining
      }
    }

    if (!bestVictim || bestSplitStart === null) {
      return null
    }

    const stolenEnd = bestVictim.end
    bestVictim.end = bestSplitStart - 1
    bestVictim.splitCount++

    const stolenTask: ActiveRangeTask = {
      id: this.nextTaskId++,
      start: bestSplitStart,
      end: stolenEnd,
      currentOffset: bestSplitStart,
      startedAt: now,
      ewmaBps: 0,
      splitCount: 0
    }
    this.inFlight.set(stolenTask.id, stolenTask)
    return stolenTask
  }

  updateProgress(taskId: number, currentOffset: number, ewmaBps?: number): void {
    const task = this.inFlight.get(taskId)
    if (!task) return
    if (Number.isFinite(currentOffset)) {
      task.currentOffset = Math.max(task.start, Math.min(task.end + 1, Math.floor(currentOffset)))
    }
    if (typeof ewmaBps === 'number' && Number.isFinite(ewmaBps) && ewmaBps > 0) {
      task.ewmaBps = task.ewmaBps > 0 ? 0.35 * ewmaBps + 0.65 * task.ewmaBps : ewmaBps
    }
  }

  markCompleted(taskId: number, writtenStart: number, writtenEnd: number): void {
    this.inFlight.delete(taskId)
    if (writtenEnd >= writtenStart) {
      this.completedRanges = mergeByteRanges(
        [...this.completedRanges, [writtenStart, writtenEnd]],
        this.totalBytes
      )
    }
  }

  requeueFailed(taskId: number, committedEnd?: number): void {
    const task = this.inFlight.get(taskId)
    if (!task) return
    this.inFlight.delete(taskId)
    const retryStart = committedEnd !== undefined ? Math.max(task.start, committedEnd + 1) : task.start
    if (retryStart <= task.end) {
      this.pending.unshift({ start: retryStart, end: task.end })
    }
  }

  hasAvailableWork(): boolean {
    if (this.pending.length > 0) return true
    for (const task of Array.from(this.inFlight.values())) {
      if (task.splitCount >= this.maxSplitsPerTask) continue
      if (this.computeAlignedSplitStart(task.currentOffset, task.end) !== null) {
        return true
      }
    }
    return false
  }

  isAllComplete(): boolean {
    if (this.pending.length > 0 || this.inFlight.size > 0) return false
    if (this.totalBytes === 0) return true
    return (
      this.completedRanges.length === 1 &&
      this.completedRanges[0][0] === 0 &&
      this.completedRanges[0][1] === this.totalBytes - 1
    )
  }

  getCompletedBytes(): number {
    let sum = 0
    for (const [start, end] of this.completedRanges) {
      sum += end - start + 1
    }
    return sum
  }

  getInFlightCount(): number {
    return this.inFlight.size
  }

  getPendingCount(): number {
    return this.pending.length
  }

  serializeProgress(): VeloraProgressV2 {
    return {
      version: 2,
      totalBytes: this.totalBytes,
      completedRanges: this.completedRanges.map(([s, e]) => [s, e])
    }
  }
}

/**
 * AIMD 自适应并发控制器：吞吐增益明显时阶梯加并发，触顶停增，遇限流或连续窗口显著降速时平滑退避，平台期冷却后支持复探
 */
export class AdaptiveConcurrencyController {
  private readonly profile: ConcurrencyProfile
  private readonly evalIntervalMs: number
  private readonly throttleCooldownMs: number
  private readonly reprobeCooldownMs: number
  private readonly minGainRatio: number

  private target: number
  private lastEvalTime: number
  private lastEvalBps = 0
  private lowGainStreak = 0
  private degradeStreak = 0
  private throttleCooldownUntil = 0
  private reprobeCooldownUntil = 0

  constructor(profile: ConcurrencyProfile, options: AdaptiveConcurrencyOptions = {}) {
    this.profile = { ...profile }
    this.evalIntervalMs = Math.max(500, options.evalIntervalMs ?? 4000)
    this.throttleCooldownMs = Math.max(1000, options.throttleCooldownMs ?? 20000)
    this.reprobeCooldownMs = Math.max(1000, options.reprobeCooldownMs ?? 30000)
    this.minGainRatio = Math.max(0.01, options.minGainRatio ?? 0.08)
    this.target = Math.max(this.profile.min, Math.min(this.profile.max, this.profile.initial))
    this.lastEvalTime = options.initialTime ?? Date.now()
  }

  getTarget(): number {
    return this.target
  }

  onThrottleSignal(now = Date.now()): number {
    this.target = Math.max(this.profile.min, Math.floor(this.target * 0.7))
    this.throttleCooldownUntil = now + this.throttleCooldownMs
    this.lowGainStreak = 0
    this.degradeStreak = 0
    this.reprobeCooldownUntil = 0
    this.lastEvalTime = now
    this.lastEvalBps = 0
    return this.target
  }

  evaluate(now: number, currentBps: number, activeWorkers: number, hasWork: boolean): number {
    if (now - this.lastEvalTime < this.evalIntervalMs) {
      return this.target
    }
    this.lastEvalTime = now

    if (this.lastEvalBps > 0 && currentBps > 0 && currentBps < this.lastEvalBps * 0.75) {
      this.degradeStreak++
      this.lowGainStreak = 0
      if (this.degradeStreak >= 2) {
        this.target = Math.max(this.profile.min, this.target - this.profile.rampStep)
        this.degradeStreak = 0
        this.lastEvalBps = currentBps
      }
      return this.target
    }
    this.degradeStreak = 0

    if (
      now < this.throttleCooldownUntil ||
      now < this.reprobeCooldownUntil ||
      !hasWork ||
      activeWorkers < this.target
    ) {
      if (this.lastEvalBps === 0 && currentBps > 0) {
        this.lastEvalBps = currentBps
      } else if (now < this.reprobeCooldownUntil && currentBps > this.lastEvalBps) {
        this.lastEvalBps = currentBps
      }
      return this.target
    }

    if (this.target >= this.profile.max) {
      if (currentBps > this.lastEvalBps) {
        this.lastEvalBps = currentBps
      }
      return this.target
    }

    if (this.lastEvalBps === 0) {
      if (currentBps > 0) {
        this.lastEvalBps = currentBps
        this.lowGainStreak = 0
        this.target = Math.min(this.profile.max, this.target + this.profile.rampStep)
      }
      return this.target
    }

    const gainRatio = (currentBps - this.lastEvalBps) / this.lastEvalBps
    if (gainRatio >= this.minGainRatio) {
      this.lowGainStreak = 0
      this.lastEvalBps = currentBps
      this.target = Math.min(this.profile.max, this.target + this.profile.rampStep)
    } else {
      this.lowGainStreak++
      if (currentBps > this.lastEvalBps) {
        this.lastEvalBps = currentBps
      }
      if (this.lowGainStreak >= 2) {
        this.reprobeCooldownUntil = now + this.reprobeCooldownMs
        this.lowGainStreak = 0
      }
    }

    return this.target
  }
}
