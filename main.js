const { app, BrowserWindow, Tray, Menu, nativeImage, ipcMain, shell, dialog, globalShortcut, screen } = require('electron');
const path = require('path');
const Store = require('electron-store');
// const FloatingWindow = require('./floating-window');
const SplitDisplayManager = require('./split-display-manager');
const { Logger, ErrorHandler } = require('./utils/logger');
const ConfigValidator = require('./utils/config-validator');
const NetworkMonitor = require('./utils/network-monitor');
const { autoUpdater } = require('electron-updater');
const { pathToFileURL } = require('url');

// 初始化存储和工具
const store = new Store();
const logger = new Logger({
  maxFileSize: 5 * 1024 * 1024, // 5MB per file
  maxFiles: 7 // 保留7个文件（一周的日志）
});
const errorHandler = new ErrorHandler(logger);
const configValidator = new ConfigValidator(logger);
const networkMonitor = new NetworkMonitor(logger);

let mainWindow = null;
let tray = null;
// let floatingWindow = null;
let splitDisplayManager = null;
let isQuitting = false;
let isInitialized = false;

const DEFAULT_UPDATE_FEED_URL = 'http://127.0.0.1:3000/update/';
let updatePromptInProgress = false;
let updateDownloadRequested = false;
let updateFeedApplied = false;

/**
 * 由页面内 window.open / target=_blank 打开的子窗口：
 * - 隐藏菜单栏（避免出现 File / Edit / View 等）
 * - 若存在第二块屏幕，将窗口放到副屏工作区内（与影像件分屏逻辑一致）
 */
function applyChildWindowDisplayAndChrome(childWindow) {
  if (!childWindow || childWindow.isDestroyed()) return;
  try {
    childWindow.setAutoHideMenuBar(true);
    if (typeof childWindow.removeMenu === 'function') {
      childWindow.removeMenu();
    } else {
      childWindow.setMenuBarVisibility(false);
    }

    const displays = screen.getAllDisplays();
    if (displays.length >= 2) {
      const primary = screen.getPrimaryDisplay();
      const secondary = displays.find((d) => d.id !== primary.id) || displays[1];
      if (secondary && secondary.workArea) {
        const { x, y, width, height } = secondary.workArea;
        childWindow.setBounds({ x, y, width, height });
        debugger;
      }
    }
  } catch (error) {
    errorHandler.handleError(error, 'applyChildWindowDisplayAndChrome');
  }
}

// ============================================================
// 子窗口单例管理器
// 统一管理前端通过 window.open / pageCommunication 打开的子窗口
// 同一 pageName 只会有一个窗口实例，重复打开时聚焦已有窗口
// ============================================================
class ChildWindowManager {
  constructor(logger, errorHandler) {
    this.logger = logger;
    this.errorHandler = errorHandler;
    this.windows = {}; // { pageName: BrowserWindow }
    this.defaultWidth = 800;
    this.defaultHeight = 600;
  }

  _applyDisplayAndChrome(win) {
    if (!win || win.isDestroyed()) return;
    try {
      win.setAutoHideMenuBar(true);
      if (typeof win.removeMenu === 'function') {
        win.removeMenu();
      } else {
        win.setMenuBarVisibility(false);
      }
      const displays = screen.getAllDisplays();
      if (displays.length >= 2) {
        const primary = screen.getPrimaryDisplay();
        const secondary = displays.find((d) => d.id !== primary.id) || displays[1];
        if (secondary && secondary.workArea) {
          const { x, y, width, height } = secondary.workArea;
          win.setBounds({ x, y, width, height });
        }
      }
    } catch (error) {
      this.errorHandler.handleError(error, 'ChildWindowManager._applyDisplayAndChrome');
    }
  }

  _createWindow(pageName, pageUrl) {
    this._destroyWindow(pageName);
    const win = new BrowserWindow({
      width: this.defaultWidth,
      height: this.defaultHeight,
      autoHideMenuBar: true,
      webPreferences: {
        nodeIntegration: true,
        contextIsolation: false,
        webSecurity: true
      },
      show: false,
      icon: path.join(__dirname, 'assets/icon.png')
    });
    this._applyDisplayAndChrome(win);

    // 加载页面
    if (pageUrl.startsWith('http')) {
      win.loadURL(pageUrl);
    } else {
      win.loadFile(path.join(__dirname, pageUrl));
    }

    win.once('ready-to-show', () => {
      win.show();
    });

    win.on('closed', () => {
      delete this.windows[pageName];
      this.logger.debug('Child window closed', { pageName });
    });

    this.windows[pageName] = win;
    this.logger.info('Child window created', { pageName, pageUrl });
    return win;
  }

  _destroyWindow(pageName) {
    if (this.windows[pageName] && !this.windows[pageName].isDestroyed()) {
      this.windows[pageName].destroy();
      delete this.windows[pageName];
    }
  }

  open(pageName, pageUrl) {
    if (this.windows[pageName] && !this.windows[pageName].isDestroyed()) {
      this.windows[pageName].focus();
      this.logger.debug('Child window already exists, focusing', { pageName });
      return { success: true, alreadyOpen: true };
    }
    this._createWindow(pageName, pageUrl);
    return { success: true };
  }

  close(pageName) {
    if (!this.windows[pageName]) {
      return { success: true, notFound: true };
    }
    this._destroyWindow(pageName);
    return { success: true };
  }

  has(pageName) {
    return !!(this.windows[pageName] && !this.windows[pageName].isDestroyed());
  }

  getWindow(pageName) {
    return this.windows[pageName];
  }
}

let childWindowManager = null;

// 初始化子窗口管理器（在其他管理器初始化后）
function initChildWindowManager() {
  if (!childWindowManager) {
    childWindowManager = new ChildWindowManager(logger, errorHandler);
  }
}

function getConfiguredTransactionTargetUrl() {
  try {
    const mainUrl = store.get('mainUrl', 'renderer/main.html');
    const transactionUrl = store.get('transactionUrl', mainUrl);
    if (!transactionUrl || typeof transactionUrl !== 'string') return '';
    const trimmed = transactionUrl.trim();
    if (!trimmed) return '';

    // Remote URL: compare via prefix match
    if (trimmed.startsWith('http')) return trimmed;

    // Local file: normalize to file:// URL form for matching did-navigate urls
    const absPath = path.join(__dirname, trimmed);
    return pathToFileURL(absPath).toString();
  } catch (error) {
    errorHandler.handleError(error, 'getConfiguredTransactionTargetUrl');
    return '';
  }
}

function isTransactionPageUrl(currentUrl) {
  if (!currentUrl || typeof currentUrl !== 'string') return false;
  const target = getConfiguredTransactionTargetUrl();
  if (!target) return false;
  // did-navigate may include query/hash; prefix match is safer
  return currentUrl.startsWith(target);
}

function updateAutoSplitDisplayByUrl(currentUrl) {
  // 已禁用自动分屏功能，现在由用户在页面A上手动点击按钮控制
  // 如需重新启用自动功能，取消下面注释即可
  /*
  try {
    if (!splitDisplayManager) return;

    // 如果没配置影像件 URL，则不自动打开（避免反复弹错误）
    const imageUrl = store.get('imageUrl', '');
    if (!imageUrl || !String(imageUrl).trim()) {
      // 若存在影像窗但配置被清空，也应关闭
      if (splitDisplayManager.hasImageWindow()) {
        splitDisplayManager.closeSplitDisplay();
      }
      return;
    }

    const onTransaction = isTransactionPageUrl(currentUrl);
    if (onTransaction) {
      if (!splitDisplayManager.hasImageWindow()) {
        const res = splitDisplayManager.openImageDisplay();
        if (res && res.success) {
          logger.info('Auto split display opened on transaction page', { url: currentUrl, displayCount: res.displayCount });
        } else if (res && res.error) {
          logger.warn('Auto split display open failed', { url: currentUrl, error: res.error });
        }
      }
    } else {
      if (splitDisplayManager.hasImageWindow()) {
        splitDisplayManager.closeSplitDisplay();
        logger.info('Auto split display closed (left transaction page)', { url: currentUrl });
      }
    }
  } catch (error) {
    errorHandler.handleError(error, 'updateAutoSplitDisplayByUrl');
  }
  */
}

function normalizeUpdateFeedUrl(url) {
  if (!url || typeof url !== 'string') return '';
  const trimmed = url.trim();
  if (!trimmed) return '';
  return trimmed.endsWith('/') ? trimmed : `${trimmed}/`;
}

function ensureUpdateDefaults() {
  if (store.get('updateFeedUrl') === undefined) {
    store.set('updateFeedUrl', DEFAULT_UPDATE_FEED_URL);
  }
  if (store.get('autoUpdateOnStartup') === undefined) {
    store.set('autoUpdateOnStartup', true);
  }
}

async function applyUpdateFeedUrl(feedUrl, { interactive = false } = {}) {
  const normalized = normalizeUpdateFeedUrl(feedUrl);
  const validation = configValidator.validateUpdateFeedUrl(normalized);
  if (!validation.valid) {
    logger.warn('Invalid update feed URL', { url: normalized, error: validation.error });
    if (interactive) {
      await dialog.showMessageBox({
        type: 'warning',
        title: '更新源配置错误',
        message: `更新源地址无效：${validation.error}`
      });
    }
    updateFeedApplied = false;
    return { ok: false, error: validation.error };
  }

  const latestYmlUrl = `${normalized}latest.yml`;
  const reachable = await networkMonitor.testUrl(latestYmlUrl);
  if (!reachable) {
    logger.warn('Update feed not reachable, skip applying feed', { latestYmlUrl });
    if (interactive) {
      await dialog.showMessageBox({
        type: 'info',
        title: '更新服务器不可达',
        message: '更新服务器不可达，本次不会检查更新。',
        detail: latestYmlUrl
      });
    }
    updateFeedApplied = false;
    return { ok: false, error: 'unreachable' };
  }

  try {
    autoUpdater.setFeedURL({ provider: 'generic', url: normalized });
    updateFeedApplied = true;
    logger.info('Update feed applied', { url: normalized });
    return { ok: true };
  } catch (error) {
    errorHandler.handleError(error, 'applyUpdateFeedUrl');
    updateFeedApplied = false;
    return { ok: false, error: error.message };
  }
}

function setupAutoUpdater() {
  // 确保“先询问，再下载”，符合“点是才更新”
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;

  autoUpdater.on('checking-for-update', () => {
    logger.info('Checking for updates...');
  });

  autoUpdater.on('update-not-available', (info) => {
    logger.info('No updates available', { info });
  });

  autoUpdater.on('error', (error) => {
    errorHandler.handleError(error, 'autoUpdater');
  });

  autoUpdater.on('update-available', async (info) => {
    try {
      logger.info('Update available', { info });
      if (updatePromptInProgress) return;
      if (updateDownloadRequested) return; // 已经点过“是”

      updatePromptInProgress = true;
      const result = await dialog.showMessageBox({
        type: 'info',
        buttons: ['是', '否'],
        defaultId: 0,
        cancelId: 1,
        title: '发现新版本',
        message: `发现新版本 ${info?.version || ''}，是否更新？`,
        detail: '点击“是”将开始下载更新；点击“否”本次不更新。'
      });
      updatePromptInProgress = false;

      if (result.response !== 0) {
        logger.info('User declined update');
        return;
      }

      updateDownloadRequested = true;
      logger.info('User accepted update, downloading...');
      await autoUpdater.downloadUpdate();
    } catch (error) {
      updatePromptInProgress = false;
      updateDownloadRequested = false;
      errorHandler.handleError(error, 'autoUpdater-update-available');
    }
  });

  autoUpdater.on('download-progress', (progressObj) => {
    logger.debug('Update download progress', {
      percent: progressObj?.percent,
      transferred: progressObj?.transferred,
      total: progressObj?.total,
      bytesPerSecond: progressObj?.bytesPerSecond
    });

    // 将下载进度同步到渲染进程，用于前端显示进度条
    try {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('update-download-progress', {
          percent: progressObj?.percent,
          transferred: progressObj?.transferred,
          total: progressObj?.total,
          bytesPerSecond: progressObj?.bytesPerSecond
        });
      }
    } catch (e) {
      logger.warn('Failed to send update-download-progress to renderer', {
        error: e?.message || e
      });
    }
  });

  autoUpdater.on('update-downloaded', async (info) => {
    try {
      logger.info('Update downloaded', { info });

      // 通知渲染进程：下载已完成
      try {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('update-download-completed', {
            version: info?.version
          });
        }
      } catch (e) {
        logger.warn('Failed to send update-download-completed to renderer', {
          error: e?.message || e
        });
      }
      console.log('update-downloaded', info);
      const result = await dialog.showMessageBox({
        type: 'info',
        buttons: ['立即安装并重启', '稍后'],
        defaultId: 0,
        cancelId: 1,
        title: '更新已下载',
        message: `更新 ${info?.version || ''} 已下载完成，是否立即安装并重启？`,
        detail: '点击“立即安装并重启”会关闭应用并完成更新。'
      });

      if (result.response === 0) {
        logger.info('Installing update and restarting...');
        autoUpdater.quitAndInstall(false, true);
      } else {
        logger.info('User postponed install (update will not auto-install on quit)');
      }
    } catch (error) {
      errorHandler.handleError(error, 'autoUpdater-update-downloaded');
    }
  });
}

async function guardedCheckForUpdates({ interactive = false } = {}) {
  if (!app.isPackaged) {
    logger.info('Skip update check: app is not packaged');
    if (interactive) {
      await dialog.showMessageBox({
        type: 'info',
        title: '开发模式',
        message: '当前为开发模式（未打包），已跳过更新检查。'
      });
    }
    return { ok: false, error: 'not_packaged' };
  }

  const feedUrl = normalizeUpdateFeedUrl(store.get('updateFeedUrl', DEFAULT_UPDATE_FEED_URL));
  const applied = await applyUpdateFeedUrl(feedUrl, { interactive });
  if (!applied.ok) return applied;

  try {
    await autoUpdater.checkForUpdates();
    return { ok: true };
  } catch (error) {
    errorHandler.handleError(error, 'guardedCheckForUpdates');
    if (interactive) {
      await dialog.showMessageBox({
        type: 'error',
        title: '检查更新失败',
        message: '检查更新失败，请稍后再试。',
        detail: error.message
      });
    }
    return { ok: false, error: error.message };
  }
}

// 开机自启设置
function setAutoLaunch() {
  try {
    const isWindows = process.platform === 'win32';

    // Windows 上通过启动参数控制“隐藏启动”，其它平台用 openAsHidden
    const loginItemSettings = {
      openAtLogin: true
    };

    if (isWindows) {
      // 标记为“从开机自启启动，并且需要隐藏到任务栏/托盘”
      loginItemSettings.args = ['--auto-launch'];
    } else {
      // macOS / Linux 可以直接使用 openAsHidden
      loginItemSettings.openAsHidden = true;
    }

    app.setLoginItemSettings(loginItemSettings);
    logger.info('Auto-launch settings configured successfully', { loginItemSettings });
  } catch (error) {
    errorHandler.handleError(error, 'setAutoLaunch');
  }
}

// 根据页面内容自动调整主窗口大小，尽量避免出现滚动条
function resizeMainWindowToContent() {
  try {
    if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.webContents) return;

    const preferred = mainWindow.webContents.getPreferredSize
      ? mainWindow.webContents.getPreferredSize()
      : null;

    if (!preferred || !preferred.width || !preferred.height) {
      return;
    }

    const currentBounds = mainWindow.getContentBounds();

    // 设置一个合理的最小/最大范围，避免窗口太小或过大
    const minWidth = 800;
    const minHeight = 600;
    const maxWidth = 1920;
    const maxHeight = 1080;

    const newWidth = Math.min(Math.max(preferred.width, minWidth), maxWidth);
    const newHeight = Math.min(Math.max(preferred.height, minHeight), maxHeight);

    if (newWidth !== currentBounds.width || newHeight !== currentBounds.height) {
      mainWindow.setContentSize(newWidth, newHeight);
      logger.debug('Main window resized to content', {
        preferredWidth: preferred.width,
        preferredHeight: preferred.height,
        newWidth,
        newHeight
      });
    }
  } catch (error) {
    errorHandler.handleError(error, 'resizeMainWindowToContent');
  }
}

// 创建主窗口
function createMainWindow() {
  try {
    // 如果主窗口已存在，直接显示并聚焦
    if (mainWindow && !mainWindow.isDestroyed()) {
      logger.debug('Main window already exists, showing and focusing');
      mainWindow.show();
      mainWindow.focus();
      return mainWindow;
    }

    logger.info('Creating main window');

    mainWindow = new BrowserWindow({
      width: 1200,
      height: 800,
      autoHideMenuBar: true,
      webPreferences: {
        nodeIntegration: true,
        contextIsolation: false,
        enableRemoteModule: true,
        webSecurity: true
      },
      show: false,
      icon: path.join(__dirname, 'assets/icon.png'),
      titleBarStyle: 'default'
    });

    // 加载本地页面（远程页面通过 iframe 在 main.html 中加载）
    // 默认加载 localhost:5173 作为首页
    const defaultHomeUrl = 'http://localhost:5173/';
    mainWindow.loadURL(defaultHomeUrl);

    mainWindow.setAutoHideMenuBar(true);
    if (typeof mainWindow.removeMenu === 'function') {
      mainWindow.removeMenu();
    } else {
      mainWindow.setMenuBarVisibility(false);
    }

    // Vue 等前端通过 window.open 打开的窗口默认在主屏且带菜单栏；在此统一处理
    // 通过 frameName -> url 映射，实现单例：同一 frameName 只会有一个窗口
    const pendingChildWindows = new Map(); // frameName -> { url }

    mainWindow.webContents.setWindowOpenHandler((details) => {
      const { url, frameName } = details;
      // 跳过 about:blank 等无用 URL
      if (!url || url === 'about:blank') {
        return { action: 'deny' };
      }
      // 注册到 pending，did-create-window 时取出并交给 ChildWindowManager 单例管理
      if (frameName && frameName !== '') {
        pendingChildWindows.set(frameName, { url });
      }
      return { action: 'allow' };
    });

    mainWindow.webContents.on('did-create-window', (childWindow, details) => {
      const { frameName } = details || {};
      const pending = frameName ? pendingChildWindows.get(frameName) : null;

      if (pending) {
        // 从 pending 中移除，避免内存泄漏
        pendingChildWindows.delete(frameName);
        // 用 ChildWindowManager 单例接管：该窗口关闭后销毁，由管理器决定是否复用
        const result = childWindowManager.open(frameName, pending.url);
        if (result && result.alreadyOpen) {
          // 已有同名窗口，直接关闭这个新创建的
          childWindow.destroy();
          return;
        }
        // 新窗口正常应用副屏+无菜单栏
        applyChildWindowDisplayAndChrome(childWindow);
      } else {
        // 无 frameName 或未注册，走原有逻辑（副屏+无菜单栏）
        applyChildWindowDisplayAndChrome(childWindow);
      }

      childWindow.once('ready-to-show', () => {
        applyChildWindowDisplayAndChrome(childWindow);
      });
    });

    // 页面首次加载完成后
    mainWindow.webContents.on('did-finish-load', () => {
      resizeMainWindowToContent();
    });

    // 监听URL变化，检测登录成功
    mainWindow.webContents.on('did-navigate', (event, url) => {
      logger.debug('Window navigated to', { url });
      checkLoginSuccessByUrl(url);
      updateAutoSplitDisplayByUrl(url);
      resizeMainWindowToContent();
    });

    mainWindow.webContents.on('did-navigate-in-page', (event, url) => {
      logger.debug('Window navigated in-page to', { url });
      checkLoginSuccessByUrl(url);
      updateAutoSplitDisplayByUrl(url);
      resizeMainWindowToContent();
    });

    // 监听页面加载错误
    mainWindow.webContents.on('did-fail-load', (event, errorCode, errorDescription, validatedURL) => {
      logger.error('Page load failed', { errorCode, errorDescription, url: validatedURL });
    });

    // 窗口关闭时隐藏到托盘
    mainWindow.on('close', (event) => {
      if (!isQuitting) {
        event.preventDefault();
        mainWindow.hide();
        logger.info('Main window hidden to tray');
      }
    });

    // 窗口被销毁时清理引用
    mainWindow.on('closed', () => {
      logger.info('Main window closed and destroyed');
      mainWindow = null;
    });

    // 窗口显示时检查登录状态
    mainWindow.on('show', () => {
      logger.debug('Main window shown');
    });

    // 窗口隐藏时
    mainWindow.on('hide', () => {
      logger.debug('Main window hidden');
    });

    mainWindow.on('minimize', () => {
      logger.debug('Main window minimized');
    });

    // 窗口准备就绪
    mainWindow.on('ready-to-show', () => {
      logger.info('Main window ready to show');
    });

    // 注册开发者工具快捷键 (Ctrl+Shift+I)
    globalShortcut.register('CommandOrControl+Shift+I', () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.toggleDevTools();
        logger.info('Developer tools toggled via shortcut');
      }
    });

    logger.info('Main window created successfully');
    return mainWindow;
  } catch (error) {
    errorHandler.handleError(error, 'createMainWindow');
    return null;
  }
}

// 安全地显示主窗口
function showMainWindow() {
  try {
    if (!mainWindow || mainWindow.isDestroyed()) {
      logger.info('Main window not exists or destroyed, creating new one');
      createMainWindow();
    } else {
      logger.debug('Showing existing main window');
      mainWindow.show();
      mainWindow.focus();
    }
  } catch (error) {
    errorHandler.handleError(error, 'showMainWindow');
  }
}

// 创建系统托盘
function createTray() {
  try {
    logger.info('Creating system tray');
    
    // 创建托盘图标
    const iconPath = path.join(__dirname, 'assets/tray-icon.png');
    const trayIcon = nativeImage.createFromPath(iconPath);
    
    if (trayIcon.isEmpty()) {
      logger.warn('Tray icon is empty, using default icon');
      // 创建一个简单的默认图标
      const defaultIcon = nativeImage.createFromDataURL('data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==');
      tray = new Tray(defaultIcon);
    } else {
      tray = new Tray(trayIcon);
    }
    
    // 设置托盘提示
    tray.setToolTip('CACP App');
    
    // 创建托盘菜单
    const contextMenu = Menu.buildFromTemplate([
      {
        label: '显示主窗口',
        click: () => {
          try {
            showMainWindow();
            logger.debug('Main window shown from tray');
          } catch (error) {
            errorHandler.handleError(error, 'tray-show-main-window');
          }
        }
      },
      {
        label: '配置设置',
        click: () => {
          try {
            showMainWindow();
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.loadFile('renderer/config.html');
              mainWindow.focus();
              logger.debug('Config page opened from tray');
            }
          } catch (error) {
            errorHandler.handleError(error, 'tray-open-config');
          }
        }
      },
      {
        label: '配置管理',
        click: () => {
          try {
            showMainWindow();
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.loadFile('renderer/config-manager.html');
              mainWindow.focus();
              logger.debug('Config manager opened from tray');
            }
          } catch (error) {
            errorHandler.handleError(error, 'tray-open-config-manager');
          }
        }
      },
      {
        label: '日志管理',
        click: () => {
          try {
            showMainWindow();
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.loadFile('renderer/log-manager.html');
              mainWindow.focus();
              logger.debug('Log manager opened from tray');
            }
          } catch (error) {
            errorHandler.handleError(error, 'tray-open-log-manager');
          }
        }
      },
      {
        label: '版本与更新…',
        click: () => {
          try {
            showMainWindow();
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.loadFile('renderer/version.html');
              mainWindow.focus();
              logger.debug('Version & update page opened from tray');
            }
          } catch (error) {
            errorHandler.handleError(error, 'tray-open-version-page');
          }
        }
      },
      {
        label: '检查更新',
        click: async () => {
          try {
            await guardedCheckForUpdates({ interactive: true });
          } catch (error) {
            errorHandler.handleError(error, 'tray-check-updates');
          }
        }
      },
     
      // { type: 'separator' },
      // {
      //   label: '分屏展示',
      //   click: () => {
      //     try {
      //       if (splitDisplayManager) {
      //         const result = splitDisplayManager.openSplitDisplay();
      //         if (result && !result.success && result.error) {
      //           dialog.showMessageBox({
      //             type: 'warning',
      //             title: '分屏展示',
      //             message: result.error
      //           });
      //         }
      //       }
      //     } catch (error) {
      //       errorHandler.handleError(error, 'tray-split-display');
      //     }
      //   }
      // },
      // {
      //   label: '关闭分屏',
      //   click: () => {
      //     try {
      //       if (splitDisplayManager) {
      //         splitDisplayManager.closeSplitDisplay();
      //       }
      //     } catch (error) {
      //       errorHandler.handleError(error, 'tray-close-split-display');
      //     }
      //   }
      // },
      { type: 'separator' },
      {
        label: '退出应用',
        click: () => {
          try {
            isQuitting = true;
            logger.info('Application quitting from tray');
            app.quit();
          } catch (error) {
            errorHandler.handleError(error, 'tray-quit-app');
          }
        }
      }
    ]);
    
    tray.setContextMenu(contextMenu);
    
    // 双击托盘图标显示主窗口
    tray.on('double-click', () => {
      try {
        showMainWindow();
        logger.debug('Main window shown from tray double-click');
      } catch (error) {
        errorHandler.handleError(error, 'tray-double-click');
      }
    });
    
    logger.info('System tray created successfully');
  } catch (error) {
    errorHandler.handleError(error, 'createTray');
  }
}

// 检查登录状态
function checkLoginStatus() {
  try {
    logger.debug('Checking login status');
    
    const isLoggedIn = store.get('isLoggedIn', false);
    const loginUrl = store.get('loginUrl', 'renderer/index.html');
    const mainUrl = store.get('mainUrl', 'renderer/main.html');
    
    // 验证配置
    const configValidation = configValidator.validateConfig({
      loginUrl,
      mainUrl,
      requireLoginOnStartup: store.get('requireLoginOnStartup', true),
      loginSuccessPatterns: store.get('loginSuccessPatterns', [])
    });
    
    if (!configValidation.valid) {
      logger.warn('Invalid configuration detected', { errors: configValidation.errors });
      // 使用默认配置
      const defaultConfig = configValidator.getDefaultConfig();
      store.set('loginUrl', defaultConfig.loginUrl);
      store.set('mainUrl', defaultConfig.mainUrl);
      return checkLoginStatus(); // 递归调用使用默认配置
    }
    
    if (!isLoggedIn) {
      // 未登录，跳转到登录页面
      logger.info('User not logged in, redirecting to login page');
      
      if (loginUrl.startsWith('http')) {
        // 检查网络连接
        if (!networkMonitor.isNetworkAvailable()) {
          logger.warn('Network not available, cannot load remote login page');
          // 回退到本地登录页面
          mainWindow.loadFile('renderer/index.html');
          return;
        }
        
        // 测试URL是否可访问
        networkMonitor.testUrl(loginUrl).then(isAccessible => {
          if (isAccessible) {
            mainWindow.loadURL(loginUrl);
          } else {
            logger.warn('Login URL not accessible, falling back to local page');
            mainWindow.loadFile('renderer/index.html');
          }
        });
      } else {
        mainWindow.loadFile(loginUrl);
      }
    } else {
      // 已登录，跳转到主界面
      logger.info('User logged in, redirecting to main page');
      
      if (mainUrl.startsWith('http')) {
        // 检查网络连接
        if (!networkMonitor.isNetworkAvailable()) {
          logger.warn('Network not available, cannot load remote main page');
          // 回退到本地主页面
          mainWindow.loadFile('renderer/main.html');
          return;
        }
        
        // 测试URL是否可访问
        networkMonitor.testUrl(mainUrl).then(isAccessible => {
          if (isAccessible) {
            mainWindow.loadURL(mainUrl);
          } else {
            logger.warn('Main URL not accessible, falling back to local page');
            mainWindow.loadFile('renderer/main.html');
          }
        });
      } else {
        mainWindow.loadFile(mainUrl);
      }
    }
  } catch (error) {
    errorHandler.handleError(error, 'checkLoginStatus');
    // 发生错误时回退到本地登录页面
    try {
      mainWindow.loadFile('renderer/index.html');
    } catch (fallbackError) {
      errorHandler.handleError(fallbackError, 'checkLoginStatus-fallback');
    }
  }
}

// 通过URL变化检测登录成功
function checkLoginSuccessByUrl(url) {
  try {
    if (!url || typeof url !== 'string') {
      logger.debug('Invalid URL provided for login success check', { url });
      return;
    }
    
    const isLoggedIn = store.get('isLoggedIn', false);
    const mainUrl = store.get('mainUrl', 'renderer/main.html');
    const loginSuccessPatterns = store.get('loginSuccessPatterns', []);
    
    logger.debug('Checking login success by URL', { url, isLoggedIn });
    
    // 如果已经登录，不需要检测
    if (isLoggedIn) {
      return;
    }
    
    // 检查URL是否匹配登录成功模式
    let loginSuccess = false;
    let matchedPattern = null;
    
    // 方案1：检查是否跳转到了主页面URL
    if (mainUrl.startsWith('http')) {
      try {
        const mainUrlObj = new URL(mainUrl);
        if (url.includes(mainUrlObj.pathname)) {
          loginSuccess = true;
          matchedPattern = 'main-url-path';
        }
      } catch (error) {
        logger.warn('Failed to parse main URL', { mainUrl, error: error.message });
      }
    }
    
    // 方案2：检查自定义的成功模式
    if (!loginSuccess && loginSuccessPatterns.length > 0) {
      for (const pattern of loginSuccessPatterns) {
        if (pattern && url.toLowerCase().includes(pattern.toLowerCase())) {
          loginSuccess = true;
          matchedPattern = pattern;
          break;
        }
      }
    }
    
    // 方案3：检查URL中是否包含成功标识
    if (!loginSuccess) {
      const successIndicators = ['dashboard', 'main', 'home', 'success', 'welcome'];
      for (const indicator of successIndicators) {
        if (url.toLowerCase().includes(indicator)) {
          loginSuccess = true;
          matchedPattern = indicator;
          break;
        }
      }
    }
    
    if (loginSuccess) {
      logger.info('Login success detected', { url, matchedPattern });
      
      // 登录成功，保存状态并跳转到主页面
      store.set('isLoggedIn', true);
      store.set('userData', {
        loginTime: new Date().toISOString(),
        loginUrl: url,
        matchedPattern: matchedPattern
      });
      
      // 跳转到主页面
      setTimeout(() => {
        try {
          if (mainUrl.startsWith('http')) {
            if (networkMonitor.isNetworkAvailable()) {
              mainWindow.loadURL(mainUrl);
            } else {
              logger.warn('Network not available for main page, using local fallback');
              mainWindow.loadFile('renderer/main.html');
            }
          } else {
            mainWindow.loadFile(mainUrl);
          }
        } catch (error) {
          errorHandler.handleError(error, 'checkLoginSuccessByUrl-redirect');
        }
      }, 500); // 延迟500ms确保页面稳定
    }
  } catch (error) {
    errorHandler.handleError(error, 'checkLoginSuccessByUrl');
  }
}

// 处理登录成功
ipcMain.on('login-success', (event, data) => {
  try {
    logger.info('Login success received from renderer', { data });
    
    if (!data || typeof data !== 'object') {
      logger.warn('Invalid login data received', { data });
      return;
    }
    
    store.set('isLoggedIn', true);
    store.set('userData', data);
    
    // 跳转到主界面
    const mainUrl = store.get('mainUrl', 'renderer/main.html');
    if (mainUrl.startsWith('http')) {
      if (networkMonitor.isNetworkAvailable()) {
        mainWindow.loadURL(mainUrl);
      } else {
        logger.warn('Network not available, using local main page');
        mainWindow.loadFile('renderer/main.html');
      }
    } else {
      mainWindow.loadFile(mainUrl);
    }
  } catch (error) {
    errorHandler.handleError(error, 'login-success-handler');
  }
});

// 处理退出登录
ipcMain.on('logout', () => {
  try {
    logger.info('Logout requested');
    
    store.set('isLoggedIn', false);
    store.delete('userData');
    
    // 跳转到登录页面
    const loginUrl = store.get('loginUrl', 'renderer/index.html');
    if (loginUrl.startsWith('http')) {
      if (networkMonitor.isNetworkAvailable()) {
        mainWindow.loadURL(loginUrl);
      } else {
        logger.warn('Network not available, using local login page');
        mainWindow.loadFile('renderer/index.html');
      }
    } else {
      mainWindow.loadFile(loginUrl);
    }
  } catch (error) {
    errorHandler.handleError(error, 'logout-handler');
  }
});

// 获取用户数据
ipcMain.handle('get-user-data', async () => {
  try {
    const userData = store.get('userData', null);
    logger.debug('User data requested', { hasData: !!userData });
    return userData;
  } catch (error) {
    errorHandler.handleError(error, 'get-user-data');
    return null;
  }
});

// 获取应用版本号（用于“版本与更新”页面显示）
ipcMain.handle('get-app-version', async () => {
  try {
    const version = app.getVersion();
    logger.debug('App version requested', { version });
    return version;
  } catch (error) {
    errorHandler.handleError(error, 'get-app-version');
    return '未知';
  }
});

// 设置登录页面URL
ipcMain.handle('set-login-url', async (event, url) => {
  try {
    logger.info('Setting login URL', { url });
    
    const validation = configValidator.validateUrl(url);
    if (!validation.valid) {
      logger.warn('Invalid login URL provided', { url, error: validation.error });
      return { success: false, error: validation.error };
    }
    
    store.set('loginUrl', url);
    logger.info('Login URL set successfully');
    return { success: true };
  } catch (error) {
    errorHandler.handleError(error, 'set-login-url');
    return { success: false, error: error.message };
  }
});

// 设置主页面URL
ipcMain.handle('set-main-url', async (event, url) => {
  try {
    logger.info('Setting main URL', { url });
    
    const validation = configValidator.validateUrl(url);
    if (!validation.valid) {
      logger.warn('Invalid main URL provided', { url, error: validation.error });
      return { success: false, error: validation.error };
    }
    
    store.set('mainUrl', url);
    logger.info('Main URL set successfully');
    return { success: true };
  } catch (error) {
    errorHandler.handleError(error, 'set-main-url');
    return { success: false, error: error.message };
  }
});

// 设置交易页面URL（分屏展示用，默认与主页面相同）
ipcMain.handle('set-transaction-url', async (event, url) => {
  try {
    logger.info('Setting transaction URL', { url });
    const validation = configValidator.validateUrl(url);
    if (!validation.valid) {
      return { success: false, error: validation.error };
    }
    store.set('transactionUrl', url);
    return { success: true };
  } catch (error) {
    errorHandler.handleError(error, 'set-transaction-url');
    return { success: false, error: error.message };
  }
});

// 设置影像件页面URL（分屏展示用，可为空）
ipcMain.handle('set-image-url', async (event, url) => {
  try {
    logger.info('Setting image URL', { url });
    const trimmed = (url && typeof url === 'string') ? url.trim() : '';
    if (trimmed) {
      if (trimmed.startsWith('http')) {
        try {
          new URL(trimmed);
        } catch (e) {
          return { success: false, error: '无效的 URL 格式' };
        }
      } else if (!trimmed.startsWith('renderer/') && !trimmed.startsWith('./') && !trimmed.startsWith('../')) {
        return { success: false, error: '无效的文件路径格式' };
      }
    }
    store.set('imageUrl', trimmed);
    return { success: true };
  } catch (error) {
    errorHandler.handleError(error, 'set-image-url');
    return { success: false, error: error.message };
  }
});

// 打开分屏展示
ipcMain.handle('open-split-display', async () => {
  try {
    if (!splitDisplayManager) return { success: false, error: '分屏管理器未初始化' };
    return splitDisplayManager.openSplitDisplay();
  } catch (error) {
    errorHandler.handleError(error, 'open-split-display');
    return { success: false, error: error.message };
  }
});

// 关闭分屏展示
ipcMain.handle('close-split-display', async () => {
  try {
    if (!splitDisplayManager) return { success: true };
    return splitDisplayManager.closeSplitDisplay();
  } catch (error) {
    errorHandler.handleError(error, 'close-split-display');
    return { success: false, error: error.message };
  }
});

// 获取显示器数量
ipcMain.handle('get-display-count', async () => {
  try {
    return splitDisplayManager ? splitDisplayManager.getDisplayCount() : 1;
  } catch (error) {
    errorHandler.handleError(error, 'get-display-count');
    return 1;
  }
});

// 处理来自页面B（影像件窗口）的消息
ipcMain.on('message-to-page-a', (event, data) => {
  try {
    logger.debug('Message from page B to page A', { data });
    // 将消息转发给主窗口（页面A所在窗口）
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('message-from-page-b', data);
    }
  } catch (error) {
    errorHandler.handleError(error, 'message-to-page-a');
  }
});

// 处理来自页面A的消息
ipcMain.on('message-to-page-b', (event, data) => {
  try {
    logger.debug('Message from page A to page B', { data });
    // 将消息转发给影像件窗口（页面B所在窗口）
    if (splitDisplayManager && splitDisplayManager.hasImageWindow()) {
      splitDisplayManager.sendMessageToImageWindow(data);
    }
  } catch (error) {
    errorHandler.handleError(error, 'message-to-page-b');
  }
});

// 向页面B发送消息（通过 IPC 转发）
ipcMain.on('broadcast-to-page-b', (event, data) => {
  try {
    logger.debug('Broadcast to page B', { data });
    if (splitDisplayManager && splitDisplayManager.hasImageWindow()) {
      splitDisplayManager.sendMessageToImageWindow(data);
    }
  } catch (error) {
    errorHandler.handleError(error, 'broadcast-to-page-b');
  }
});

// 页面A发送打开页面B的命令
ipcMain.handle('open-page-b', async () => {
  try {
    if (!splitDisplayManager) return { success: false, error: '分屏管理器未初始化' };
    return splitDisplayManager.openSplitDisplay();
  } catch (error) {
    errorHandler.handleError(error, 'open-page-b');
    return { success: false, error: error.message };
  }
});

// 页面A发送关闭页面B的命令
ipcMain.handle('close-page-b', async () => {
  try {
    if (!splitDisplayManager) return { success: false, error: '分屏管理器未初始化' };
    return splitDisplayManager.closeSplitDisplay();
  } catch (error) {
    errorHandler.handleError(error, 'close-page-b');
    return { success: false, error: error.message };
  }
});

// 获取页面B的显示状态
ipcMain.handle('is-page-b-visible', async () => {
  try {
    return splitDisplayManager ? splitDisplayManager.hasImageWindow() : false;
  } catch (error) {
    errorHandler.handleError(error, 'is-page-b-visible');
    return false;
  }
});

// ============================================================
// 子窗口单例管理 IPC
// pageCommunication.openAboutPage() 会发送 'openPage' 消息，
// 在此统一拦截，根据 page 名称用 ChildWindowManager 单例打开/聚焦窗口
// ============================================================

// 监听前端 pageCommunication.sendMessage('openPage', { page: 'about' })
ipcMain.on('openPage', (event, data) => {
  try {
    const { page } = data || {};
    if (!page) {
      logger.warn('openPage received without page name');
      return;
    }

    // 将页面名称映射为实际 URL（可扩展为从配置读取）
    const pageUrlMap = {
      about: '/about'
    };
    const pageUrl = pageUrlMap[page];
    if (!pageUrl) {
      logger.warn('Unknown page name:', page);
      return;
    }

    // 通过单例管理器打开，重复打开只聚焦已有窗口
    const result = childWindowManager.open(page, pageUrl);
    logger.info('openPage result', { page, result });
  } catch (error) {
    errorHandler.handleError(error, 'openPage');
  }
});

// 通用子窗口打开（供前端直接调用）
ipcMain.handle('open-child-window', async (event, { pageName, pageUrl }) => {
  try {
    if (!childWindowManager) {
      return { success: false, error: '子窗口管理器未初始化' };
    }
    return childWindowManager.open(pageName, pageUrl);
  } catch (error) {
    errorHandler.handleError(error, 'open-child-window');
    return { success: false, error: error.message };
  }
});

// 通用子窗口关闭
ipcMain.handle('close-child-window', async (event, { pageName }) => {
  try {
    if (!childWindowManager) return { success: false, error: '子窗口管理器未初始化' };
    return childWindowManager.close(pageName);
  } catch (error) {
    errorHandler.handleError(error, 'close-child-window');
    return { success: false, error: error.message };
  }
});

// 查询子窗口是否已打开
ipcMain.handle('has-child-window', async (event, { pageName }) => {
  try {
    return childWindowManager ? childWindowManager.has(pageName) : false;
  } catch (error) {
    errorHandler.handleError(error, 'has-child-window');
    return false;
  }
});

// 向指定子窗口发送消息
ipcMain.handle('send-to-child-window', async (event, { pageName, data }) => {
  try {
    const win = childWindowManager ? childWindowManager.getWindow(pageName) : null;
    if (!win || win.isDestroyed()) {
      return { success: false, error: '窗口不存在' };
    }
    win.webContents.send('message-from-parent', data);
    return { success: true };
  } catch (error) {
    errorHandler.handleError(error, 'send-to-child-window');
    return { success: false, error: error.message };
  }
});

// 交易页面向影像件窗口发送参数（用于显示与当前交易对应的影像件）
ipcMain.on('split-display-send-image-param', (event, params) => {
  try {
    if (splitDisplayManager && params != null) {
      splitDisplayManager.sendImageParam(typeof params === 'object' ? params : { param: params });
    }
  } catch (error) {
    errorHandler.handleError(error, 'split-display-send-image-param');
  }
});

// 获取当前配置
ipcMain.handle('get-config', async () => {
  try {
    const mainUrl = store.get('mainUrl', 'renderer/main.html');
    const config = {
      loginUrl: store.get('loginUrl', 'renderer/index.html'),
      mainUrl,
      transactionUrl: store.get('transactionUrl', mainUrl),
      imageUrl: store.get('imageUrl', ''),
      isLoggedIn: store.get('isLoggedIn', false),
      requireLoginOnStartup: store.get('requireLoginOnStartup', true),
      loginSuccessPatterns: store.get('loginSuccessPatterns', []),
      updateFeedUrl: store.get('updateFeedUrl', DEFAULT_UPDATE_FEED_URL),
      autoUpdateOnStartup: store.get('autoUpdateOnStartup', true)
    };
    
    logger.debug('Configuration requested', { config });
    return config;
  } catch (error) {
    errorHandler.handleError(error, 'get-config');
    return configValidator.getDefaultConfig();
  }
});

// 设置是否每次开机都需要登录
ipcMain.handle('set-require-login-on-startup', async (event, require) => {
  try {
    logger.info('Setting require login on startup', { require });
    
    if (typeof require !== 'boolean') {
      logger.warn('Invalid require login on startup value', { require });
      return { success: false, error: 'Value must be a boolean' };
    }
    
    store.set('requireLoginOnStartup', require);
    logger.info('Require login on startup set successfully');
    return { success: true };
  } catch (error) {
    errorHandler.handleError(error, 'set-require-login-on-startup');
    return { success: false, error: error.message };
  }
});

// 设置登录成功模式
ipcMain.handle('set-login-success-patterns', async (event, patterns) => {
  try {
    logger.info('Setting login success patterns', { patterns });
    
    const validation = configValidator.validateLoginSuccessPatterns(patterns);
    if (!validation.valid) {
      logger.warn('Invalid login success patterns provided', { patterns, error: validation.error });
      return { success: false, error: validation.error };
    }
    
    store.set('loginSuccessPatterns', patterns);
    logger.info('Login success patterns set successfully');
    return { success: true };
  } catch (error) {
    errorHandler.handleError(error, 'set-login-success-patterns');
    return { success: false, error: error.message };
  }
});

// 设置更新源 URL（必须 http/https 且以 / 结尾）
ipcMain.handle('set-update-feed-url', async (event, url) => {
  try {
    logger.info('Setting update feed URL', { url });

    const normalized = normalizeUpdateFeedUrl(url);
    const validation = configValidator.validateUpdateFeedUrl(normalized);
    if (!validation.valid) {
      logger.warn('Invalid update feed URL provided', { url: normalized, error: validation.error });
      return { success: false, error: validation.error };
    }

    store.set('updateFeedUrl', normalized);
    const applied = await applyUpdateFeedUrl(normalized, { interactive: false });
    return { success: true, applied: applied.ok, appliedError: applied.ok ? null : applied.error };
  } catch (error) {
    errorHandler.handleError(error, 'set-update-feed-url');
    return { success: false, error: error.message };
  }
});

// 设置启动时自动检查更新
ipcMain.handle('set-auto-update-on-startup', async (event, enabled) => {
  try {
    logger.info('Setting auto update on startup', { enabled });

    if (typeof enabled !== 'boolean') {
      return { success: false, error: 'Value must be a boolean' };
    }

    store.set('autoUpdateOnStartup', enabled);
    return { success: true };
  } catch (error) {
    errorHandler.handleError(error, 'set-auto-update-on-startup');
    return { success: false, error: error.message };
  }
});

// 手动检查更新（用于配置页/托盘）
ipcMain.handle('check-for-updates', async () => {
  return await guardedCheckForUpdates({ interactive: true });
});

// 重置所有配置
ipcMain.on('reset-all-config', () => {
  try {
    logger.info('Resetting all configuration');
    store.clear();
  } catch (error) {
    errorHandler.handleError(error, 'reset-all-config');
  }
});

// 获取日志文件信息
ipcMain.handle('get-log-files', async () => {
  try {
    const logFiles = logger.getLogFiles();
    logger.debug('Log files requested', { count: logFiles.length });
    return logFiles;
  } catch (error) {
    errorHandler.handleError(error, 'get-log-files');
    return [];
  }
});

// 获取日志配置
ipcMain.handle('get-log-config', async () => {
  try {
    const config = logger.getConfig();
    logger.debug('Log config requested');
    return config;
  } catch (error) {
    errorHandler.handleError(error, 'get-log-config');
    return null;
  }
});

// 清理所有日志
ipcMain.handle('clear-all-logs', async () => {
  try {
    logger.info('Clearing all log files');
    logger.clearAllLogs();
    return { success: true };
  } catch (error) {
    errorHandler.handleError(error, 'clear-all-logs');
    return { success: false, error: error.message };
  }
});

// 导航到主界面
ipcMain.on('navigate-to-main', () => {
  try {
    logger.debug('Navigating to main page');
    
    if (mainWindow && !mainWindow.isDestroyed()) {
      const isLoggedIn = store.get('isLoggedIn', false);
      const mainUrl = store.get('mainUrl', 'renderer/main.html');
      
      if (isLoggedIn) {
        // 已登录，跳转到主界面
        if (mainUrl.startsWith('http')) {
          if (networkMonitor.isNetworkAvailable()) {
            mainWindow.loadURL(mainUrl);
          } else {
            logger.warn('Network not available, using local main page');
            mainWindow.loadFile('renderer/main.html');
          }
        } else {
          mainWindow.loadFile(mainUrl);
        }
      } else {
        // 未登录，跳转到登录页面
        const loginUrl = store.get('loginUrl', 'renderer/index.html');
        if (loginUrl.startsWith('http')) {
          if (networkMonitor.isNetworkAvailable()) {
            mainWindow.loadURL(loginUrl);
          } else {
            logger.warn('Network not available, using local login page');
            mainWindow.loadFile('renderer/index.html');
          }
        } else {
          mainWindow.loadFile(loginUrl);
        }
      }
      
      mainWindow.focus();
    }
  } catch (error) {
    errorHandler.handleError(error, 'navigate-to-main');
  }
});

// 打开配置页面
ipcMain.on('open-config-page', () => {
  if (mainWindow) {
    mainWindow.loadFile('renderer/config.html');
    mainWindow.show();
    mainWindow.focus();
  }
});

// 打开配置管理页面
ipcMain.on('open-config-manager', () => {
  if (mainWindow) {
    mainWindow.loadFile('renderer/config-manager.html');
    mainWindow.show();
    mainWindow.focus();
  }
});

// 处理悬浮框拖动
// ipcMain.on('drag-floating-window', (event, position) => {
//   if (floatingWindow) {
//     floatingWindow.moveTo(position.x, position.y);
//   }
// });

// 显示主窗口
ipcMain.on('show-main-window', () => {
  try {
    showMainWindow();
    logger.debug('Main window shown from floating window');
  } catch (error) {
    errorHandler.handleError(error, 'show-main-window-ipc');
  }
});

// 显示悬浮框右键菜单
ipcMain.on('show-floating-context-menu', () => {
  try {
    const contextMenu = Menu.buildFromTemplate([
      {
        label: '显示主窗口',
        click: () => {
          try {
            showMainWindow();
            logger.debug('Main window shown from floating context menu');
          } catch (error) {
            errorHandler.handleError(error, 'floating-context-show-main');
          }
        }
      },
      {
        label: '配置设置',
        click: () => {
          try {
            showMainWindow();
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.loadFile('renderer/config.html');
              mainWindow.focus();
              logger.debug('Config page opened from floating context menu');
            }
          } catch (error) {
            errorHandler.handleError(error, 'floating-context-config');
          }
        }
      },
      {
        label: '配置管理',
        click: () => {
          try {
            showMainWindow();
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.loadFile('renderer/config-manager.html');
              mainWindow.focus();
              logger.debug('Config manager opened from floating context menu');
            }
          } catch (error) {
            errorHandler.handleError(error, 'floating-context-config-manager');
          }
        }
      },
      {
        label: '日志管理',
        click: () => {
          try {
            showMainWindow();
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.loadFile('renderer/log-manager.html');
              mainWindow.focus();
              logger.debug('Log manager opened from floating context menu');
            }
          } catch (error) {
            errorHandler.handleError(error, 'floating-context-log-manager');
          }
        }
      },
      // {
      //   label: '显示悬浮框',
      //   click: () => {
      //     try {
      //       if (floatingWindow) {
      //         floatingWindow.show();
      //         logger.debug('Floating window shown from floating context menu');
      //       } else {
      //         floatingWindow = new FloatingWindow();
      //         logger.debug('Floating window recreated from floating context menu');
      //       }
      //     } catch (error) {
      //       errorHandler.handleError(error, 'floating-context-show-floating');
      //     }
      //   }
      // },
      // {
      //   label: '隐藏悬浮框',
      //   click: () => {
      //     try {
      //       if (floatingWindow) {
      //         floatingWindow.hide();
      //         logger.debug('Floating window hidden from floating context menu');
      //       }
      //     } catch (error) {
      //       errorHandler.handleError(error, 'floating-context-hide');
      //     }
      //   }
      // },
      { type: 'separator' },
      {
        label: '退出应用',
        click: () => {
          try {
            isQuitting = true;
            logger.info('Application quitting from floating context menu');
            app.quit();
          } catch (error) {
            errorHandler.handleError(error, 'floating-context-quit');
          }
        }
      }
    ]);
    
    contextMenu.popup();
  } catch (error) {
    errorHandler.handleError(error, 'show-floating-context-menu');
  }
});

// 确保应用只有一个实例
const gotTheLock = app.requestSingleInstanceLock();

if (!gotTheLock) {
  logger.info('Another instance is already running, quitting');
  app.quit();
} else {
  app.on('second-instance', (event, commandLine, workingDirectory) => {
    // 当尝试启动第二个实例时，显示第一个实例的窗口
    logger.info('Second instance attempted, showing existing window');
    showMainWindow();
  });
}

// 彻底隐藏 Electron 应用菜单栏（对所有窗口都生效）
app.on('ready', () => {
  app.applicationMenu = null;
});

// 应用准备就绪
app.whenReady().then(async () => {
  try {
    logger.info('Application starting up');

    ensureUpdateDefaults();
    setupAutoUpdater();
    
    // 设置开机自启
    setAutoLaunch();
    
    // 启动网络监控
    //networkMonitor.start();
    
    // 检查是否需要每次开机都重新登录
    const requireLoginOnStartup = store.get('requireLoginOnStartup', true);
    if (requireLoginOnStartup) {
      logger.info('Clearing login state on startup');
      // 每次启动时清除登录状态（确保每次开机都需要重新登录）
      store.set('isLoggedIn', false);
      store.delete('userData');
    }
    
    // 创建主窗口
    createMainWindow();
    
    // 创建系统托盘
    createTray();
    
    // 创建悬浮框
    // try {
    //   floatingWindow = new FloatingWindow();
    //   logger.info('Floating window created successfully');
    // } catch (error) {
    //   errorHandler.handleError(error, 'create-floating-window');
    //   logger.warn('Floating window creation failed, continuing without it');
    // }

    // 创建分屏展示管理器
    splitDisplayManager = new SplitDisplayManager(
      () => mainWindow,
      logger,
      errorHandler,
      store,
      networkMonitor
    );

    // 初始化子窗口管理器
    initChildWindowManager();

    // 判断是否为“开机自启”启动
    const isWindows = process.platform === 'win32';
    let startedFromAutoLaunch = false;

    try {
      const loginSettings = app.getLoginItemSettings
        ? app.getLoginItemSettings()
        : null;

      if (loginSettings && typeof loginSettings === 'object') {
        // Electron 在多平台上都提供 wasOpenedAtLogin
        startedFromAutoLaunch = !!loginSettings.wasOpenedAtLogin;
      }

      // 保险起见，再根据我们设置的启动参数二次判断（主要针对 Windows）
      if (!startedFromAutoLaunch && isWindows) {
        startedFromAutoLaunch = process.argv.includes('--auto-launch');
      }
    } catch (e) {
      errorHandler.handleError(e, 'detect-auto-launch');
    }

    // 初始化时不再自动打开/关闭影像件副屏，由用户在页面A上手动点击按钮控制
    /*
    try {
      if (mainWindow && mainWindow.webContents) {
        const currentUrl = mainWindow.webContents.getURL();
        if (currentUrl) updateAutoSplitDisplayByUrl(currentUrl);
      }
    } catch (e) {
      errorHandler.handleError(e, 'init-auto-split-display');
    }
    */
    
    // 初始检查登录状态
    checkLoginStatus();

    // 如果是开机自启，则将主窗口最小化到任务栏（或托盘），避免打扰用户；
    // 否则，正常显示主窗口。
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (startedFromAutoLaunch) {
        // Windows：最小化到任务栏；其它平台：保持隐藏，由托盘或菜单唤起
        if (isWindows) {
          mainWindow.minimize();
        } else {
          // 非 Windows 平台，已经通过 openAsHidden 隐藏启动，这里不主动 show
        }
      } else {
        // 用户手动启动时，直接显示主窗口
        showMainWindow();
      }
    }

    // 启动后自动检查更新（可关闭）。URL 不可达则跳过，不影响启动。
    const autoUpdateOnStartup = store.get('autoUpdateOnStartup', true);
    if (autoUpdateOnStartup) {
      setTimeout(() => {
        guardedCheckForUpdates({ interactive: app.isPackaged }).catch((e) => {
          errorHandler.handleError(e, 'startup-update-check');
        });
      }, 2000);
    }
    
    isInitialized = true;
    logger.info('Application initialized successfully');
  } catch (error) {
    errorHandler.handleError(error, 'app-ready-critical');
    logger.error('Critical error during application startup');
  }
});

// 所有窗口关闭时
app.on('window-all-closed', () => {
  try {
    logger.info('All windows closed');
    // 在 macOS 上，应用通常会保持活跃状态
    if (process.platform !== 'darwin') {
      app.quit();
    }
  } catch (error) {
    errorHandler.handleError(error, 'window-all-closed');
  }
});

// 应用激活时
app.on('activate', () => {
  try {
    logger.debug('Application activated');
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
    } else {
      // 如果有窗口存在，确保主窗口显示
      showMainWindow();
    }
  } catch (error) {
    errorHandler.handleError(error, 'app-activate');
  }
});

// 应用退出前
app.on('before-quit', () => {
  try {
    logger.info('Application quitting');
    isQuitting = true;
    
    // 停止网络监控
    networkMonitor.stop();
    
    // 清理资源
    // if (floatingWindow) {
    //   floatingWindow.destroy();
    // }
    if (splitDisplayManager) {
      splitDisplayManager.closeSplitDisplay();
    }
  } catch (error) {
    errorHandler.handleError(error, 'before-quit');
  }
});
