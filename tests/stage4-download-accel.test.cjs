/**
 * 阶段 4 网盘与直链下载加速引擎自动化回归测试：
 * 1. rangeScheduler: panType 并发画像 / CdnNodePool / Work Stealing / AIMD
 * 2. BaiduProvider + PanService: 多 CDN 候选 URL 提取排序与双缓存隔离脱敏
 * 3. downloadDirectFileTask: 本地 HTTP 多 CDN 调度、302 缓存与 403 驱逐、Work Stealing 抢占缩界与 v2 断点续传
 * 4. Downloader: 自动从 PanService 水合多 CDN 候选列表与多节点鉴权头
 */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const Module = require('module');
const path = require('path');
const { execFileSync } = require('child_process');

const rootDir = path.resolve(__dirname, '..');
const tmpDir = path.join(rootDir, 'tmp', `stage4-accel-test-${Date.now()}`);
const esbuildBin = path.join(rootDir, 'node_modules', '.bin', 'esbuild');

function bundleToCjs(entryPath, outName, extraArgs = []) {
  fs.mkdirSync(tmpDir, { recursive: true });
  const outFile = path.join(tmpDir, outName);
  execFileSync(
    esbuildBin,
    [entryPath, '--bundle', '--platform=node', '--format=cjs', ...extraArgs, `--outfile=${outFile}`],
    { cwd: rootDir, stdio: 'pipe' }
  );
  return outFile;
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

async function runTests() {
  fs.mkdirSync(tmpDir, { recursive: true });

  const appDataDir = path.join(tmpDir, 'userdata');
  fs.mkdirSync(appDataDir, { recursive: true });
  const fakeStoreFile = path.join(tmpDir, 'fake-electron-store.cjs');
  fs.writeFileSync(
    fakeStoreFile,
    `
      module.exports = class FakeStore {
        constructor() { this.store = { maxMemoryBufferMB: 64, maxConcurrentDownloads: 3, autoCompressVideo: false }; }
        get(k) { return this.store[k]; }
        set(k, v) { this.store[k] = v; }
        delete(k) { delete this.store[k]; }
      };
    `
  );

  let mockNetFetch = async () => ({
    status: 200,
    ok: true,
    headers: { get: () => null },
    text: async () => '{}',
    json: async () => ({})
  });

  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') {
      return {
        app: {
          getPath: () => appDataDir,
          getName: () => 'velora',
          getVersion: () => '1.14.1',
          isPackaged: false
        },
        net: { fetch: (...args) => mockNetFetch(...args) },
        safeStorage: { isEncryptionAvailable: () => false },
        BrowserWindow: class {}
      };
    }
    return origLoad.apply(this, arguments);
  };

  let httpServer = null;

  try {
    // 1. rangeScheduler 核心算法单元测试
    const {
      resolveConcurrencyProfile,
      CdnNodePool,
      mergeByteRanges,
      parseVeloraProgressFile,
      DynamicRangeScheduler,
      AdaptiveConcurrencyController
    } = require(bundleToCjs(path.join(rootDir, 'electron/downloader/rangeScheduler.ts'), 'rangeScheduler.cjs'));

    assert.deepStrictEqual(resolveConcurrencyProfile('https://cdn-oss-thirdparty.example.com/file', '', 'quark'), {
      initial: 32,
      min: 8,
      max: 64,
      rampStep: 8
    });
    assert.strictEqual(resolveConcurrencyProfile('https://cdn.example.com/file', '', 'uc').max, 64);
    assert.strictEqual(resolveConcurrencyProfile('https://d11.baidupcs.com/file').initial, 16);
    assert.strictEqual(resolveConcurrencyProfile('https://d11.baidupcs.com/file').max, 32);
    assert.strictEqual(resolveConcurrencyProfile('https://www.123865.com/download').max, 32);
    assert.strictEqual(resolveConcurrencyProfile('https://cdn.sandai.net/file', '', 'xunlei').initial, 8);

    const pool = new CdnNodePool(['https://cdn-a.test/f', 'https://cdn-b.test/f']);
    const p1 = pool.pickNode(1000);
    const p2 = pool.pickNode(1000);
    assert.notStrictEqual(p1.sourceUrl, p2.sourceUrl);
    pool.reportSample(p1.sourceUrl, 2 * 1024 * 1024, 100);
    pool.reportSample(p2.sourceUrl, 100 * 1024, 1000);
    pool.releaseNode(p1.sourceUrl);
    pool.releaseNode(p2.sourceUrl);
    const p3 = pool.pickNode(2000);
    assert.strictEqual(p3.sourceUrl, p1.sourceUrl);
    pool.releaseNode(p3.sourceUrl);

    pool.setResolvedUrl(p1.sourceUrl, 'https://final-cdn-a.test/f?token=1', true);
    const p4 = pool.pickNode(2500);
    assert.strictEqual(p4.requestUrl, 'https://final-cdn-a.test/f?token=1');
    assert.strictEqual(p4.stripCredentials, true);
    pool.releaseNode(p4.sourceUrl);
    assert.strictEqual(pool.evictResolvedUrl(p1.sourceUrl), true);
    assert.strictEqual(pool.evictResolvedUrl(p1.sourceUrl), false);

    pool.reportError(p1.sourceUrl, 429, 3000);
    const p5 = pool.pickNode(3100);
    assert.strictEqual(p5.sourceUrl, p2.sourceUrl);
    pool.releaseNode(p5.sourceUrl);

    const totalLen = 2 * 1024 * 1024;
    assert.deepStrictEqual(parseVeloraProgressFile({ chunkSize: 512 * 1024, completed: [0, 2] }, totalLen), [
      [0, 512 * 1024 - 1],
      [1024 * 1024, 1536 * 1024 - 1]
    ]);
    assert.deepStrictEqual(
      mergeByteRanges(
        [
          [0, 99],
          [100, 199],
          [300, 500]
        ],
        1000
      ),
      [
        [0, 199],
        [300, 500]
      ]
    );

    const sched = new DynamicRangeScheduler(totalLen, 2 * 1024 * 1024);
    const tMain = sched.acquireNext(0);
    assert.ok(tMain);
    sched.updateProgress(tMain.id, 128 * 1024, 40 * 1024);
    const tStolen = sched.acquireNext(1000);
    assert.ok(tStolen);
    assert.strictEqual(tMain.end + 1, tStolen.start);
    assert.strictEqual(tStolen.start % 4096, 0);
    const expectedShrinkEnd = tMain.end;
    sched.requeueFailed(tMain.id);
    const tRequeued = sched.acquireNext(1200);
    assert.strictEqual(tRequeued.start, 0);
    assert.strictEqual(tRequeued.end, expectedShrinkEnd);

    const aimd = new AdaptiveConcurrencyController(
      { initial: 16, min: 6, max: 32, rampStep: 4 },
      { evalIntervalMs: 4000, throttleCooldownMs: 20000, minGainRatio: 0.08, initialTime: 0 }
    );
    assert.strictEqual(aimd.evaluate(4000, 1000 * 1024, 16, true), 20);
    assert.strictEqual(aimd.evaluate(8000, 1200 * 1024, 20, true), 24);
    assert.strictEqual(aimd.evaluate(12000, 1210 * 1024, 24, true), 24);
    assert.strictEqual(aimd.evaluate(16000, 1220 * 1024, 24, true), 24);
    assert.strictEqual(aimd.evaluate(20000, 1500 * 1024, 24, true), 24);
    assert.strictEqual(aimd.onThrottleSignal(21000), 16);
    assert.strictEqual(aimd.evaluate(26000, 1600 * 1024, 16, true), 16);

    const aimdStab = new AdaptiveConcurrencyController(
      { initial: 16, min: 6, max: 32, rampStep: 4 },
      { evalIntervalMs: 4000, throttleCooldownMs: 20000, reprobeCooldownMs: 30000, minGainRatio: 0.08, initialTime: 0 }
    );
    assert.strictEqual(aimdStab.evaluate(4000, 1000 * 1024, 16, true), 20);
    assert.strictEqual(aimdStab.evaluate(8000, 700 * 1024, 20, true), 20);
    assert.strictEqual(aimdStab.evaluate(12000, 950 * 1024, 20, true), 20);
    assert.strictEqual(aimdStab.evaluate(16000, 700 * 1024, 20, true), 20);
    assert.strictEqual(aimdStab.evaluate(20000, 650 * 1024, 20, true), 16);
    assert.strictEqual(aimdStab.evaluate(24000, 1000 * 1024, 16, true), 20);
    assert.strictEqual(aimdStab.evaluate(28000, 1020 * 1024, 20, true), 20);
    assert.strictEqual(aimdStab.evaluate(32000, 1030 * 1024, 20, true), 20);
    assert.strictEqual(aimdStab.evaluate(36000, 1300 * 1024, 20, true), 20);
    assert.strictEqual(aimdStab.evaluate(64000, 1600 * 1024, 20, true), 24);
    console.log('[PASS] 1. rangeScheduler 并发画像、CdnNodePool、Work Stealing 与 AIMD 校验');

    // 2. 本地多 CDN HTTP 服务 + BaiduProvider / PanService / DirectRunner / Downloader 实测
    const sampleSize = 3 * 1024 * 1024;
    const sampleBuffer = crypto.randomBytes(sampleSize);
    const sampleSha256 = crypto.createHash('sha256').update(sampleBuffer).digest('hex');

    const smallStealSize = 1024 * 1024;
    const smallStealBuf = crypto.randomBytes(smallStealSize);
    const smallStealSha256 = crypto.createHash('sha256').update(smallStealBuf).digest('hex');

    let redirectHits = 0;
    let directHits = 0;
    let expireRedirectHits = 0;
    let expireCdnServed = 0;
    let expire403Injected = false;
    let slowCdnChunks = 0;
    let fastCdnChunks = 0;
    let seenStealSplitReq = false;
    let firstDelayInjected = false;
    let downloaderNodeAHits = 0;
    let downloaderNodeBHits = 0;
    let seenBaiduCookieCount = 0;
    let concurrent403Hits = 0;
    let concurrent403NewHits = 0;

    const handleRangeSend = (req, res, buf, delayPer64kMs = 0) => {
      const rangeHeader = req.headers.range;
      if (!rangeHeader) {
        res.writeHead(200, { 'Content-Length': buf.length });
        res.end(buf);
        return;
      }
      const m = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader);
      if (!m) {
        res.writeHead(416);
        res.end();
        return;
      }
      const start = parseInt(m[1], 10);
      const end = m[2] ? Math.min(buf.length - 1, parseInt(m[2], 10)) : buf.length - 1;
      const slice = buf.subarray(start, end + 1);
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${buf.length}`,
        'Content-Length': slice.length,
        'Accept-Ranges': 'bytes'
      });

      const isProbe = start === 0 && end === 0;
      if (isProbe || delayPer64kMs <= 0) {
        res.end(slice);
        return;
      }

      let pos = 0;
      const blockSize = 64 * 1024;
      const pump = () => {
        if (res.destroyed || req.destroyed) return;
        if (pos >= slice.length) {
          res.end();
          return;
        }
        const chunk = slice.subarray(pos, Math.min(slice.length, pos + blockSize));
        pos += chunk.length;
        res.write(chunk);
        setTimeout(pump, delayPer64kMs);
      };
      setTimeout(pump, delayPer64kMs);
    };

    httpServer = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/redirect') {
        redirectHits++;
        res.writeHead(302, { Location: `http://127.0.0.1:${httpServer.address().port}/cdn-direct` });
        res.end();
        return;
      }
      if (u.pathname === '/cdn-direct') {
        directHits++;
        handleRangeSend(req, res, sampleBuffer, 0);
        return;
      }
      if (u.pathname === '/redirect-expire') {
        expireRedirectHits++;
        const gen = expire403Injected ? 'v2' : 'v1';
        res.writeHead(302, { Location: `http://127.0.0.1:${httpServer.address().port}/cdn-expire-${gen}` });
        res.end();
        return;
      }
      if (u.pathname === '/cdn-expire-v1') {
        if (!expire403Injected && expireCdnServed >= 1) {
          expire403Injected = true;
          res.writeHead(403);
          res.end('expired');
          return;
        }
        expireCdnServed++;
        handleRangeSend(req, res, sampleBuffer, 0);
        return;
      }
      if (u.pathname === '/cdn-expire-v2') {
        handleRangeSend(req, res, sampleBuffer, 0);
        return;
      }
      if (u.pathname === '/cdn-slow') {
        slowCdnChunks++;
        handleRangeSend(req, res, sampleBuffer, 180);
        return;
      }
      if (u.pathname === '/cdn-fast') {
        fastCdnChunks++;
        handleRangeSend(req, res, sampleBuffer, 0);
        return;
      }
      if (u.pathname === '/steal-shrink-test') {
        const rangeHeader = req.headers.range || '';
        if (rangeHeader === 'bytes=262144-524287') {
          seenStealSplitReq = true;
        }
        if (rangeHeader === 'bytes=0-524287' && !firstDelayInjected) {
          firstDelayInjected = true;
          res.writeHead(206, {
            'Content-Range': `bytes 0-524287/${smallStealSize}`,
            'Content-Length': 524288,
            'Accept-Ranges': 'bytes'
          });
          setTimeout(() => {
            if (!res.destroyed && !req.destroyed) {
              res.end(smallStealBuf.subarray(0, 524288));
            }
          }, 180);
          return;
        }
        handleRangeSend(req, res, smallStealBuf, 0);
        return;
      }
      if (u.pathname === '/pan-cdn-a' || u.pathname === '/pan-cdn-b') {
        if (String(req.headers.cookie || '').includes('secret_bduss_val')) {
          seenBaiduCookieCount++;
        }
        if (u.pathname === '/pan-cdn-a') downloaderNodeAHits++;
        else downloaderNodeBHits++;
        handleRangeSend(req, res, sampleBuffer, u.pathname === '/pan-cdn-a' ? 120 : 0);
        return;
      }
      if (u.pathname === '/concurrent-403-old') {
        if (req.headers.range === 'bytes=0-0') {
          handleRangeSend(req, res, sampleBuffer, 0);
          return;
        }
        concurrent403Hits++;
        const hitIdx = concurrent403Hits;
        const delayMs = hitIdx === 1 ? 0 : hitIdx <= 3 ? 25 : 150;
        setTimeout(() => {
          if (!res.destroyed && !req.destroyed) {
            res.writeHead(403);
            res.end('concurrent expired');
          }
        }, delayMs);
        return;
      }
      if (u.pathname === '/concurrent-403-new') {
        concurrent403NewHits++;
        handleRangeSend(req, res, sampleBuffer, 0);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const port = httpServer.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const makeHeadersObj = (map = {}) => ({
      get: (k) => map[k.toLowerCase()] || null
    });
    mockNetFetch = async (url) => {
      if (String(url).includes('locatedownload')) {
        if (String(url).includes(encodeURIComponent('/movies/downloader.bin'))) {
          return {
            status: 200,
            ok: true,
            headers: makeHeadersObj(),
            json: async () => ({
              errno: 0,
              size: sampleSize,
              urls: [
                { url: `${baseUrl}/pan-cdn-a`, encrypt: 0 },
                { url: `${baseUrl}/pan-cdn-b`, encrypt: 0 }
              ]
            })
          };
        }
        return {
          status: 200,
          ok: true,
          headers: makeHeadersObj(),
          json: async () => ({
            errno: 0,
            size: 1024000,
            urls: [
              { url: 'http://plain-http.baidupcs.com/file?node=http1', encrypt: 0 },
              { url: 'https://cdn-b.baidupcs.com/file?node=b1', encrypt: 0 },
              { url: 'https://cdn-b.baidupcs.com/file?node=b2', encrypt: 0 },
              { url: 'https://cdn-c.baidupcs.com/file?node=c1', encrypt: 0 },
              { url: 'https://enc-d.baidupcs.com/file?node=d1', encrypt: 1 }
            ]
          })
        };
      }
      return { status: 200, ok: true, headers: makeHeadersObj(), json: async () => ({ errno: 0 }) };
    };

    const mainBarrelEntry = path.join(tmpDir, 'main-barrel.ts');
    fs.writeFileSync(
      mainBarrelEntry,
      [
        `export { panService } from ${JSON.stringify(path.join(rootDir, 'electron/pan/service.ts'))};`,
        `export { panAccountManager } from ${JSON.stringify(path.join(rootDir, 'electron/pan/accountManager.ts'))};`,
        `export { downloader } from ${JSON.stringify(path.join(rootDir, 'electron/downloader/index.ts'))};`,
        `export { downloadDirectFileTask } from ${JSON.stringify(path.join(rootDir, 'electron/downloader/directRunner.ts'))};`
      ].join('\n')
    );
    const { panService, panAccountManager, downloader, downloadDirectFileTask } = require(
      bundleToCjs(mainBarrelEntry, 'mainBarrel.cjs', [
        '--external:electron',
        `--alias:electron-store=${fakeStoreFile}`
      ])
    );
    panAccountManager.saveAccount({
      type: 'baidu',
      name: 'tester',
      cookies: { BDUSS: 'secret_bduss_val', STOKEN: 'secret_stoken' },
      updatedAt: Date.now()
    });

    const driveRes = await panService.getDriveDownloadUrls('baidu', ['/movies/sample.mp4']);
    assert.strictEqual(driveRes.success, true);
    const baiduLink = driveRes.links['/movies/sample.mp4'];
    assert.ok(baiduLink && Array.isArray(baiduLink.candidateUrls));
    assert.strictEqual(baiduLink.url, 'https://cdn-b.baidupcs.com/file?node=b1');
    assert.strictEqual(baiduLink.candidateUrls[1], 'https://cdn-c.baidupcs.com/file?node=c1');
    assert.strictEqual(baiduLink.headers.Cookie, undefined);
    assert.strictEqual(panService.getCachedCandidateUrls(baiduLink.url).length, 5);
    console.log('[PASS] 2. BaiduProvider + PanService 多 CDN 候选 URL 提取排序与凭据双缓存校验');

    const makeHost = () => ({
      buildTaskHeaders: () => ({ 'User-Agent': 'VeloraTest/1.0' }),
      refreshCommandPanLink: async () => false,
      sendProgress: () => {},
      getTaskSpeed: () => 512 * 1024
    });

    const out3a = path.join(tmpDir, 'out-302-cache.bin');
    await downloadDirectFileTask(
      { id: 't-302', url: `${baseUrl}/redirect`, savePath: out3a, startBytes: 0, totalBytes: sampleSize },
      new AbortController(),
      makeHost()
    );
    assert.strictEqual(sha256File(out3a), sampleSha256);
    assert.strictEqual(redirectHits, 1);
    assert.ok(directHits >= 6);

    const out3b = path.join(tmpDir, 'out-302-evict.bin');
    await downloadDirectFileTask(
      { id: 't-evict', url: `${baseUrl}/redirect-expire`, savePath: out3b, startBytes: 0, totalBytes: sampleSize },
      new AbortController(),
      makeHost()
    );
    assert.strictEqual(sha256File(out3b), sampleSha256);
    assert.ok(expireRedirectHits >= 2);

    const out3c = path.join(tmpDir, 'out-multi-cdn.bin');
    await downloadDirectFileTask(
      {
        id: 't-multi-cdn',
        url: `${baseUrl}/cdn-slow`,
        candidateUrls: [`${baseUrl}/cdn-slow`, `${baseUrl}/cdn-fast`],
        savePath: out3c,
        startBytes: 0,
        totalBytes: sampleSize
      },
      new AbortController(),
      makeHost()
    );
    assert.strictEqual(sha256File(out3c), sampleSha256);
    assert.ok(fastCdnChunks > slowCdnChunks);

    const out3d = path.join(tmpDir, 'out-steal-resume.bin');
    const abortCtrl = new AbortController();
    let pausedErr = null;
    try {
      await downloadDirectFileTask(
        { id: 't-resume-1', url: `${baseUrl}/cdn-slow`, savePath: out3d, startBytes: 0, totalBytes: sampleSize },
        abortCtrl,
        {
          ...makeHost(),
          sendProgress: (p) => {
            if (p.receivedBytes >= 1024 * 1024 && !abortCtrl.signal.aborted) {
              abortCtrl.abort();
            }
          }
        }
      );
    } catch (err) {
      pausedErr = err;
    }
    assert.ok(pausedErr && pausedErr.name === 'AbortError');
    const veloraPath = out3d + '.velora';
    assert.ok(fs.existsSync(veloraPath));
    assert.strictEqual(JSON.parse(fs.readFileSync(veloraPath, 'utf8')).version, 2);

    await downloadDirectFileTask(
      { id: 't-resume-2', url: `${baseUrl}/cdn-fast`, savePath: out3d, startBytes: 0, totalBytes: sampleSize },
      new AbortController(),
      makeHost()
    );
    assert.strictEqual(sha256File(out3d), sampleSha256);
    assert.strictEqual(fs.existsSync(veloraPath), false);

    const out3e = path.join(tmpDir, 'out-steal-shrink.bin');
    await downloadDirectFileTask(
      { id: 't-steal-shrink', url: `${baseUrl}/steal-shrink-test`, savePath: out3e, startBytes: 0, totalBytes: smallStealSize },
      new AbortController(),
      makeHost()
    );
    assert.strictEqual(seenStealSplitReq, true);
    assert.strictEqual(sha256File(out3e), smallStealSha256);

    let concurrentRefreshCalls = 0;
    const out3f = path.join(tmpDir, 'out-concurrent-403.bin');
    await downloadDirectFileTask(
      {
        id: 't-concurrent-403',
        url: `${baseUrl}/concurrent-403-old`,
        savePath: out3f,
        startBytes: 0,
        totalBytes: sampleSize,
        panContext: { panType: 'quark', mode: 'drive', fid: 'fid_concurrent_403' }
      },
      new AbortController(),
      {
        ...makeHost(),
        refreshCommandPanLink: async (c) => {
          concurrentRefreshCalls++;
          await new Promise((r) => setTimeout(r, 70));
          c.url = `${baseUrl}/concurrent-403-new`;
          c.candidateUrls = [c.url];
          return true;
        }
      }
    );
    assert.strictEqual(concurrentRefreshCalls, 1);
    assert.ok(concurrent403Hits >= 6);
    assert.ok(concurrent403NewHits >= 6);
    assert.strictEqual(sha256File(out3f), sampleSha256);
    console.log('[PASS] 3. downloadDirectFileTask 302 缓存、多 CDN 分流、Work Stealing 缩界、并发 403 单次刷新与 v2 断点续传闭环');

    const dlRes = await panService.getDriveDownloadUrls('baidu', ['/movies/downloader.bin']);
    assert.strictEqual(dlRes.success, true);
    const out4 = path.join(tmpDir, 'out-downloader-pan.bin');
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Downloader 任务超时')), 15000);
      downloader.setWindow({
        isDestroyed: () => false,
        webContents: {
          send: (_ch, payload) => {
            if (payload && payload.id === 'dl_pan_integ') {
              if (payload.status === 'completed') {
                clearTimeout(timeout);
                resolve();
              } else if (payload.status === 'error') {
                clearTimeout(timeout);
                reject(new Error(payload.errorMsg || 'download error'));
              }
            }
          }
        }
      });
      downloader.startDownload({
        id: 'dl_pan_integ',
        url: dlRes.urls['/movies/downloader.bin'],
        savePath: out4,
        startBytes: 0,
        totalBytes: sampleSize,
        panContext: {
          panType: 'baidu',
          mode: 'drive',
          fid: '/movies/downloader.bin'
        }
      });
    });
    assert.strictEqual(sha256File(out4), sampleSha256);
    assert.ok(downloaderNodeAHits >= 1 && downloaderNodeBHits >= 1);
    assert.ok(seenBaiduCookieCount >= 6);
    console.log('[PASS] 4. Downloader 自动水合多 CDN 节点与主进程 Cookie 凭据端到端闭环');
  } finally {
    if (httpServer) {
      await new Promise((resolve) => httpServer.close(() => resolve()));
    }
    Module._load = origLoad;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error('[FAIL]', err);
  process.exit(1);
});
