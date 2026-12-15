export const SECONDARY_INSTANCE_ENV_KEY = 'VELORA_SECONDARY_INSTANCE'

export interface SingleInstanceAppLike {
  requestSingleInstanceLock?: () => boolean
  quit: () => void
  on?: (event: string, listener: (...args: any[]) => void) => void
  isReady?: () => boolean
}

export interface FocusableWindowLike {
  isDestroyed: () => boolean
  isMinimized: () => boolean
  restore: () => void
  show: () => void
  focus: () => void
  moveTop?: () => void
}

export interface SplashWindowLike {
  isDestroyed: () => boolean
  show: () => void
  focus: () => void
}

export interface MainWindowRestoreDeps {
  getMainWindow: () => FocusableWindowLike | null
  getSplashWindow?: () => SplashWindowLike | null
  getIsFirstScreenReady?: () => boolean
  isAppReady: () => boolean
  createWindow: () => void
}

export type WindowRestoreResult = 'focused' | 'splash' | 'recreated' | 'pending'

/**
 * 判断当前进程是否因未获得单实例锁而处于即将退出的次实例状态
 */
export function isSecondaryInstanceProcess(): boolean {
  return process.env[SECONDARY_INSTANCE_ENV_KEY] === '1'
}

/**
 * 仅供自动化测试清理次实例环境变量标记
 */
export function resetSecondaryInstanceFlagForTest(): void {
  delete process.env[SECONDARY_INSTANCE_ENV_KEY]
}

/**
 * 申请 Electron 单实例锁；若已有实例运行，则标记次实例状态并立即触发退出，防止后续初始化副作用干扰主实例
 */
export function acquireSingleInstanceLock(appLike: SingleInstanceAppLike): boolean {
  if (!appLike || typeof appLike.requestSingleInstanceLock !== 'function') {
    return true
  }

  const gotLock = appLike.requestSingleInstanceLock()
  if (!gotLock) {
    process.env[SECONDARY_INSTANCE_ENV_KEY] = '1'
    if (typeof appLike.quit === 'function') {
      appLike.quit()
    }
    return false
  }

  delete process.env[SECONDARY_INSTANCE_ENV_KEY]
  return true
}

/**
 * 统一唤起或恢复主窗口（兼容最小化、隐藏托盘、首屏启动中及窗口已销毁状态）
 */
export function focusOrRestoreMainWindow(deps: MainWindowRestoreDeps): WindowRestoreResult {
  const mainWindow = deps.getMainWindow()
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (deps.getIsFirstScreenReady && !deps.getIsFirstScreenReady()) {
      const splash = deps.getSplashWindow?.()
      if (splash && !splash.isDestroyed()) {
        splash.show()
        splash.focus()
      }
      return 'splash'
    }

    if (mainWindow.isMinimized()) {
      mainWindow.restore()
    }
    mainWindow.show()
    if (typeof mainWindow.moveTop === 'function') {
      mainWindow.moveTop()
    }
    mainWindow.focus()
    return 'focused'
  }

  if (deps.isAppReady()) {
    deps.createWindow()
    return 'recreated'
  }

  return 'pending'
}

/**
 * 注册 second-instance 事件监听：当用户重复启动程序时，将已有主窗口恢复并置前聚焦
 */
export function registerSecondInstanceHandler(
  appLike: SingleInstanceAppLike,
  deps: MainWindowRestoreDeps,
  onDetected?: (argv: string[], workingDirectory: string, result: WindowRestoreResult) => void
): void {
  if (!appLike || typeof appLike.on !== 'function') return

  appLike.on('second-instance', (_event: unknown, argv: string[] = [], workingDirectory = '') => {
    const result = focusOrRestoreMainWindow(deps)
    onDetected?.(argv, workingDirectory, result)
  })
}
