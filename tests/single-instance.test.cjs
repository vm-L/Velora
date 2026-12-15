/**
 * 单实例锁与次实例零副作用自动化回归测试（直调真实主进程源码）：
 * 1. singleInstance.ts: acquireSingleInstanceLock / focusOrRestoreMainWindow 全窗口状态 / registerSecondInstanceHandler
 * 2. bootstrap.ts + logger.ts + store.ts: 验证 userData 先于锁初始化、次实例不清空主实例 app.log、不初始化 electron-store
 * 3. main.ts: 验证次实例直接退出且不启动 mediaStreamServer / 不注册 whenReady / before-quit；主实例同步注册 second-instance
 */
const assert = require('assert');
const fs = require('fs');
const Module = require('module');
const path = require('path');
const { execFileSync } = require('child_process');

const rootDir = path.resolve(__dirname, '..');
const esbuildBin = path.join(rootDir, 'node_modules', '.bin', 'esbuild');

function bundleEntry(tmpDir, entryPath, outName) {
  fs.mkdirSync(tmpDir, { recursive: true });
  const outFile = path.join(tmpDir, outName);
  execFileSync(
    esbuildBin,
    [
      entryPath,
      '--bundle',
      '--platform=node',
      '--format=cjs',
      '--external:electron',
      '--external:electron-store',
      `--outfile=${outFile}`
    ],
    { cwd: rootDir, stdio: 'pipe' }
  );
  return outFile;
}

async function runSingleInstanceSuite() {
  const tmpDir = path.join(rootDir, 'tmp', `single-instance-test-${Date.now()}`);
  fs.mkdirSync(tmpDir, { recursive: true });

  const origLoad = Module._load;
  const origPortableDir = process.env.PORTABLE_EXECUTABLE_DIR;
  const origSecondaryEnv = process.env.VELORA_SECONDARY_INSTANCE;

  try {
    // 1. 直接测试 electron/main/singleInstance.ts 真实函数
    const singleInstanceMod = require(
      bundleEntry(tmpDir, path.join(rootDir, 'electron/main/singleInstance.ts'), 'singleInstance.cjs')
    );
    const {
      acquireSingleInstanceLock,
      focusOrRestoreMainWindow,
      isSecondaryInstanceProcess,
      registerSecondInstanceHandler,
      resetSecondaryInstanceFlagForTest
    } = singleInstanceMod;

    resetSecondaryInstanceFlagForTest();
    assert.strictEqual(acquireSingleInstanceLock({ quit: () => {} }), true);
    assert.strictEqual(isSecondaryInstanceProcess(), false);

    let quitCalls = 0;
    const primaryApp = {
      requestSingleInstanceLock: () => true,
      quit: () => {
        quitCalls++;
      }
    };
    assert.strictEqual(acquireSingleInstanceLock(primaryApp), true);
    assert.strictEqual(quitCalls, 0);
    assert.strictEqual(isSecondaryInstanceProcess(), false);

    const secondaryApp = {
      requestSingleInstanceLock: () => false,
      quit: () => {
        quitCalls++;
      }
    };
    assert.strictEqual(acquireSingleInstanceLock(secondaryApp), false);
    assert.strictEqual(quitCalls, 1);
    assert.strictEqual(isSecondaryInstanceProcess(), true);

    // 还原后测试 focusOrRestoreMainWindow 全部 5 种状态
    resetSecondaryInstanceFlagForTest();

    // (a) 最小化主窗口 -> restore + show + moveTop + focus
    const callOrderMin = [];
    const minWin = {
      isDestroyed: () => false,
      isMinimized: () => true,
      restore: () => callOrderMin.push('restore'),
      show: () => callOrderMin.push('show'),
      moveTop: () => callOrderMin.push('moveTop'),
      focus: () => callOrderMin.push('focus')
    };
    assert.strictEqual(
      focusOrRestoreMainWindow({
        getMainWindow: () => minWin,
        getIsFirstScreenReady: () => true,
        isAppReady: () => true,
        createWindow: () => callOrderMin.push('createWindow')
      }),
      'focused'
    );
    assert.deepStrictEqual(callOrderMin, ['restore', 'show', 'moveTop', 'focus']);

    // (b) 隐藏到托盘（未最小化）-> show + moveTop + focus（不调 restore）
    const callOrderHidden = [];
    const hiddenWin = {
      isDestroyed: () => false,
      isMinimized: () => false,
      restore: () => callOrderHidden.push('restore'),
      show: () => callOrderHidden.push('show'),
      moveTop: () => callOrderHidden.push('moveTop'),
      focus: () => callOrderHidden.push('focus')
    };
    assert.strictEqual(
      focusOrRestoreMainWindow({
        getMainWindow: () => hiddenWin,
        getIsFirstScreenReady: () => true,
        isAppReady: () => true,
        createWindow: () => callOrderHidden.push('createWindow')
      }),
      'focused'
    );
    assert.deepStrictEqual(callOrderHidden, ['show', 'moveTop', 'focus']);

    // (c) 首屏启动中 -> 聚焦 Splash，不抢显未就绪主窗口
    const splashCalls = [];
    const mainWinStarting = {
      isDestroyed: () => false,
      isMinimized: () => false,
      restore: () => splashCalls.push('main-restore'),
      show: () => splashCalls.push('main-show'),
      focus: () => splashCalls.push('main-focus')
    };
    const splashWin = {
      isDestroyed: () => false,
      show: () => splashCalls.push('splash-show'),
      focus: () => splashCalls.push('splash-focus')
    };
    assert.strictEqual(
      focusOrRestoreMainWindow({
        getMainWindow: () => mainWinStarting,
        getSplashWindow: () => splashWin,
        getIsFirstScreenReady: () => false,
        isAppReady: () => true,
        createWindow: () => splashCalls.push('createWindow')
      }),
      'splash'
    );
    assert.deepStrictEqual(splashCalls, ['splash-show', 'splash-focus']);

    // (d) 主窗口已销毁且 app.isReady() === true -> 重建窗口
    let createdCount = 0;
    assert.strictEqual(
      focusOrRestoreMainWindow({
        getMainWindow: () => null,
        isAppReady: () => true,
        createWindow: () => {
          createdCount++;
        }
      }),
      'recreated'
    );
    assert.strictEqual(createdCount, 1);

    // (e) 主窗口尚未创建且 app.isReady() === false -> pending
    assert.strictEqual(
      focusOrRestoreMainWindow({
        getMainWindow: () => null,
        isAppReady: () => false,
        createWindow: () => {
          createdCount++;
        }
      }),
      'pending'
    );
    assert.strictEqual(createdCount, 1);

    // (f) registerSecondInstanceHandler 正确触发回调与窗口恢复
    const listeners = {};
    const eventApp = {
      quit: () => {},
      on: (evt, fn) => {
        listeners[evt] = fn;
      }
    };
    const detected = [];
    registerSecondInstanceHandler(
      eventApp,
      {
        getMainWindow: () => minWin,
        getIsFirstScreenReady: () => true,
        isAppReady: () => true,
        createWindow: () => {}
      },
      (argv, cwd, res) => detected.push({ argv, cwd, res })
    );
    assert.strictEqual(typeof listeners['second-instance'], 'function');
    listeners['second-instance']({}, ['Velora.exe'], 'C:\\Velora');
    assert.deepStrictEqual(detected, [{ argv: ['Velora.exe'], cwd: 'C:\\Velora', res: 'focused' }]);
    console.log('[PASS] 1. singleInstance.ts 锁申请、全窗口状态恢复与 second-instance 分发校验');

    // 2. 真实 bootstrap + logger + store 次实例零副作用验证（不清空主实例 app.log、不初始化 electron-store）
    const portableDir = path.join(tmpDir, 'portable');
    fs.mkdirSync(portableDir, { recursive: true });
    const existingLogPath = path.join(portableDir, 'app.log');
    const primaryLogContent = '[2026-12-15 10:00:00.000] [INFO] [Main] Primary instance active\n';
    fs.writeFileSync(existingLogPath, primaryLogContent, 'utf8');
    process.env.PORTABLE_EXECUTABLE_DIR = portableDir;

    const bootSequence = [];
    let storeConstructedCount = 0;
    let bootQuitCount = 0;

    const fakeStorePath = path.join(tmpDir, 'mock-electron-store.cjs');
    fs.writeFileSync(
      fakeStorePath,
      `
        module.exports = class MockStore {
          constructor() {
            global.__VELORA_TEST_STORE_INIT__ = (global.__VELORA_TEST_STORE_INIT__ || 0) + 1;
            this.store = {};
          }
          get() { return undefined; }
          set() {}
        };
      `
    );
    global.__VELORA_TEST_STORE_INIT__ = 0;

    const createMockElectron = (lockResult) => {
      const appEvents = new Map();
      let whenReadyCalled = 0;
      let quitCalled = 0;
      const app = {
        commandLine: { appendSwitch: () => {} },
        isPackaged: false,
        getPath: (name) => (name === 'downloads' ? path.join(portableDir, 'downloads') : path.join(portableDir, 'data')),
        getName: () => 'velora',
        getVersion: () => '1.14.2',
        setPath: (key, val) => bootSequence.push(`setPath:${key}:${val}`),
        setAppUserModelId: () => bootSequence.push('setAppUserModelId'),
        requestSingleInstanceLock: () => {
          bootSequence.push('requestSingleInstanceLock');
          return lockResult;
        },
        quit: () => {
          quitCalled++;
          bootQuitCount++;
          bootSequence.push('quit');
        },
        exit: () => {},
        isReady: () => false,
        whenReady: () => {
          whenReadyCalled++;
          return new Promise(() => {});
        },
        on: (evt, fn) => {
          if (!appEvents.has(evt)) appEvents.set(evt, []);
          appEvents.get(evt).push(fn);
        }
      };
      return {
        electronMock: {
          app,
          BrowserWindow: class {
            static getAllWindows() {
              return [];
            }
          },
          Tray: class {},
          nativeImage: { createEmpty: () => ({ isEmpty: () => true }), createFromPath: () => ({ isEmpty: () => true }), createFromDataURL: () => ({ isEmpty: () => true }) },
          nativeTheme: { shouldUseDarkColors: false, on: () => {} },
          ipcMain: { on: () => {}, handle: () => {}, removeHandler: () => {} },
          session: { defaultSession: { webRequest: { onBeforeSendHeaders: () => {}, onHeadersReceived: () => {} }, setProxy: async () => {}, resolveProxy: async () => 'DIRECT' } },
          net: { fetch: async () => ({ status: 200, ok: true, headers: { get: () => null }, text: async () => '{}', json: async () => ({}) }) },
          safeStorage: { isEncryptionAvailable: () => false },
          dialog: {},
          shell: {}
        },
        getStats: () => ({ appEvents, whenReadyCalled, quitCalled })
      };
    };

    // 构造真实入口组合：先加载 bootstrap，再加载 logger 和 store
    const comboEntry = path.join(tmpDir, 'secondary-combo-entry.ts');
    const rel = (p) => './' + path.relative(tmpDir, path.join(rootDir, p)).replace(/\\/g, '/');
    fs.writeFileSync(
      comboEntry,
      [
        `import { hasSingleInstanceLock } from '${rel('electron/main/bootstrap.ts')}';`,
        `import { logger } from '${rel('electron/logger.ts')}';`,
        `import { storeManager } from '${rel('electron/store.ts')}';`,
        `export { hasSingleInstanceLock, logger, storeManager };`
      ].join('\n')
    );
    const comboBundle = bundleEntry(tmpDir, comboEntry, 'secondary-combo.cjs');

    const secondaryEnvMock = createMockElectron(false);
    Module._load = function (request) {
      if (request === 'electron') return secondaryEnvMock.electronMock;
      if (request === 'electron-store') return require(fakeStorePath);
      return origLoad.apply(this, arguments);
    };

    resetSecondaryInstanceFlagForTest();
    const comboResult = require(comboBundle);
    await new Promise((r) => setTimeout(r, 40));

    assert.strictEqual(comboResult.hasSingleInstanceLock, false);
    assert.strictEqual(bootQuitCount, 1);
    const userDataIdx = bootSequence.findIndex((s) => s.startsWith('setPath:userData:'));
    const lockIdx = bootSequence.indexOf('requestSingleInstanceLock');
    assert.ok(userDataIdx !== -1 && lockIdx > userDataIdx, '必须先设置 userData 路径再申请单实例锁');

    // 验证次实例既没有清空主实例 app.log，也没有在意外打日志时覆盖它
    comboResult.logger.warn('Test', 'secondary instance should not write to primary log');
    comboResult.logger.flushSync();
    assert.strictEqual(fs.readFileSync(existingLogPath, 'utf8'), primaryLogContent);
    storeConstructedCount = global.__VELORA_TEST_STORE_INIT__ || 0;
    assert.strictEqual(storeConstructedCount, 0, '次实例不应初始化 electron-store');
    console.log('[PASS] 2. bootstrap + logger + store 次实例顺序与零副作用保护（不清空主日志/不触碰配置）');

    // 3. 打包真实 electron/main.ts 验证次实例不启动媒体服务、不注册 whenReady/before-quit
    const mainBundle = bundleEntry(tmpDir, path.join(rootDir, 'electron/main.ts'), 'main-secondary.cjs');
    const secondaryMainMock = createMockElectron(false);
    Module._load = function (request) {
      if (request === 'electron') return secondaryMainMock.electronMock;
      if (request === 'electron-store') return require(fakeStorePath);
      return origLoad.apply(this, arguments);
    };

    resetSecondaryInstanceFlagForTest();
    require(mainBundle);
    const secStats = secondaryMainMock.getStats();
    assert.strictEqual(secStats.quitCalled, 1, '次实例加载 main.ts 后必须触发 app.quit()');
    assert.strictEqual(secStats.whenReadyCalled, 0, '次实例不得执行 app.whenReady()');
    assert.strictEqual(secStats.appEvents.has('before-quit'), false, '次实例不得注册 before-quit');
    assert.strictEqual(secStats.appEvents.has('second-instance'), false, '次实例不得注册 second-instance');
    assert.strictEqual(fs.readFileSync(existingLogPath, 'utf8'), primaryLogContent, '次实例加载 main.ts 后主日志必须保持原样');

    // 4. 打包真实 electron/main.ts 验证主实例同步注册 second-instance 且在 whenReady 之前生效
    const primaryMainBundle = bundleEntry(tmpDir, path.join(rootDir, 'electron/main.ts'), 'main-primary.cjs');
    const primaryMainMock = createMockElectron(true);
    Module._load = function (request) {
      if (request === 'electron') return primaryMainMock.electronMock;
      if (request === 'electron-store') return require(fakeStorePath);
      return origLoad.apply(this, arguments);
    };

    resetSecondaryInstanceFlagForTest();
    require(primaryMainBundle);
    const priStats = primaryMainMock.getStats();
    assert.strictEqual(priStats.quitCalled, 0, '主实例不应退出');
    assert.strictEqual(priStats.whenReadyCalled, 1, '主实例应正常进入 app.whenReady()');
    assert.strictEqual(priStats.appEvents.has('second-instance'), true, '主实例必须注册 second-instance 监听');
    assert.strictEqual(priStats.appEvents.has('before-quit'), true, '主实例必须注册 before-quit 监听');
    // 触发一次启动期 second-instance（此时主窗口未创建，应安全进入 pending 不抛错）
    priStats.appEvents.get('second-instance')[0]({}, ['Velora.exe'], portableDir);
    console.log('[PASS] 3. electron/main.ts 真实入口单实例门控（次实例零副作用退出、主实例同步监听 second-instance）');
  } finally {
    Module._load = origLoad;
    delete global.__VELORA_TEST_STORE_INIT__;
    if (origPortableDir === undefined) {
      delete process.env.PORTABLE_EXECUTABLE_DIR;
    } else {
      process.env.PORTABLE_EXECUTABLE_DIR = origPortableDir;
    }
    if (origSecondaryEnv === undefined) {
      delete process.env.VELORA_SECONDARY_INSTANCE;
    } else {
      process.env.VELORA_SECONDARY_INSTANCE = origSecondaryEnv;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

if (require.main === module) {
  runSingleInstanceSuite()
    .then(() => {
      // 主实例测试中 startMediaStreamServer 启动了本地 HTTP server，完成后主动退出
      process.exit(0);
    })
    .catch((err) => {
      console.error('[FAIL]', err);
      process.exit(1);
    });
}

module.exports = { runSingleInstanceSuite };
