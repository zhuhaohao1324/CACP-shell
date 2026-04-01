/**
 * 分屏展示管理器
 * - 双显示器：交易页面在主屏，影像件页面在副屏
 * - 单显示器：交易页面全屏，影像件页面以堆叠方式浮在上层
 */
const { BrowserWindow, screen } = require('electron');
const path = require('path');

class SplitDisplayManager {
  constructor(getMainWindow, logger, errorHandler, store, networkMonitor) {
    this.getMainWindow = typeof getMainWindow === 'function' ? getMainWindow : () => getMainWindow;
    this.logger = logger;
    this.errorHandler = errorHandler;
    this.store = store;
    this.networkMonitor = networkMonitor;
    this.imageWindow = null;
  }

  /**
   * 获取显示器数量
   */
  getDisplayCount() {
    try {
      const displays = screen.getAllDisplays();
      return displays.length;
    } catch (error) {
      this.errorHandler.handleError(error, 'getDisplayCount');
      return 1;
    }
  }

  /**
   * 获取主屏和副屏信息
   */
  getDisplayBounds() {
    const displays = screen.getAllDisplays();
    const primary = screen.getPrimaryDisplay();
    const primaryBounds = primary.bounds;
    const primaryWorkArea = primary.workArea;

    let secondaryBounds = null;
    let secondaryWorkArea = null;
    if (displays.length >= 2) {
      const secondary = displays.find(d => d.id !== primary.id) || displays[1];
      secondaryBounds = secondary.bounds;
      secondaryWorkArea = secondary.workArea;
    }

    return {
      displayCount: displays.length,
      primary: { bounds: primaryBounds, workArea: primaryWorkArea },
      secondary: secondaryBounds ? { bounds: secondaryBounds, workArea: secondaryWorkArea } : null
    };
  }

  /**
   * 加载 URL 到窗口（支持本地文件或网络 URL）
   */
  loadUrl(win, url) {
    if (!url || !win || win.isDestroyed()) return;
    if (url.startsWith('http')) {
      if (this.networkMonitor && this.networkMonitor.isNetworkAvailable()) {
        win.loadURL(url);
      } else {
        this.logger.warn('Network not available, cannot load remote URL', { url });
        win.loadFile('renderer/main.html');
      }
    } else {
      win.loadFile(path.join(__dirname, url));
    }
  }

  /**
   * 打开分屏展示（仅打开影像件窗口，不重载主窗口）
   * - 双显示器：影像件窗口在副屏全屏显示
   * - 单显示器：影像件窗口以堆叠方式浮在主窗口上层
   */
  openSplitDisplay() {
    try {
      const imageUrl = this.store.get('imageUrl', '');

      if (!imageUrl || !imageUrl.trim()) {
        this.logger.warn('Image URL not configured for split display');
        return { success: false, error: '请先在配置中设置影像件页面 URL' };
      }

      const mainWindow = this.getMainWindow();
      if (!mainWindow || mainWindow.isDestroyed()) {
        return { success: false, error: '主窗口不可用' };
      }

      // 只打开影像件窗口，不重载主窗口
      const imageResult = this.openImageDisplay();
      if (!imageResult || imageResult.success !== true) {
        return imageResult || { success: false, error: '打开影像件窗口失败' };
      }

      this.logger.info('Split display opened', { displayCount: imageResult.displayCount, imageUrl });
      return { success: true, displayCount: imageResult.displayCount };
    } catch (error) {
      this.errorHandler.handleError(error, 'openSplitDisplay');
      return { success: false, error: error.message };
    }
  }

  /**
   * 仅打开影像件窗口（不重载主窗口）
   * - 双显示器：影像件窗口在副屏全屏显示
   * - 单显示器：影像件窗口以堆叠方式浮在主窗口上层
   */
  openImageDisplay() {
    try {
      if (this.hasImageWindow()) {
        return { success: true, alreadyOpen: true, displayCount: this.getDisplayCount() };
      }

      const imageUrl = this.store.get('imageUrl', '');
      if (!imageUrl || !imageUrl.trim()) {
        this.logger.warn('Image URL not configured for image display');
        return { success: false, error: '请先在配置中设置影像件页面 URL' };
      }

      const { displayCount, primary, secondary } = this.getDisplayBounds();
      if (displayCount >= 2 && secondary) {
        // 双显示器：影像件窗口在副屏全屏显示
        this._createImageWindowOnSecondary(secondary, imageUrl);
      } else {
        // 单显示器：影像件窗口以堆叠方式浮在主窗口上层
        this._createImageWindowAsOverlay(primary, imageUrl);
      }

      this.logger.info('Image display opened', { displayCount, imageUrl });
      return { success: true, displayCount };
    } catch (error) {
      this.errorHandler.handleError(error, 'openImageDisplay');
      return { success: false, error: error.message };
    }
  }

  /**
   * 在副屏创建影像件窗口（全屏）
   */
  _createImageWindowOnSecondary(secondary, imageUrl) {
    this._destroyImageWindow();

    const { workArea } = secondary;
    const { x, y, width, height } = workArea;
    const mainWindow = this.getMainWindow();

    this.imageWindow = new BrowserWindow({
      x,
      y,
      width,
      height,
      title: '影像件',
      autoHideMenuBar: true,
      webPreferences: {
        nodeIntegration: true,
        contextIsolation: false,
        webSecurity: true
      },
      icon: path.join(__dirname, 'assets/icon.png')
    });

    // 注入通信脚本，让页面B可以发送消息
    this._injectBridgeScript(this.imageWindow, mainWindow);

    this.loadUrl(this.imageWindow, imageUrl);
    this.imageWindow.setMenuBarVisibility(false);

    this.imageWindow.on('closed', () => {
      this.imageWindow = null;
      this.logger.debug('Image window closed (secondary display)');
      // 通知主窗口页面B已关闭
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('page-b-closed');
      }
    });

    this.logger.info('Image window created on secondary display', { x, y, width, height });
  }

  /**
   * 单显示器时创建堆叠浮层窗口（可拖动、可调整大小）
   */
  _createImageWindowAsOverlay(primary, imageUrl) {
    this._destroyImageWindow();

    const { workArea } = primary;
    const { width: screenW, height: screenH } = workArea;
    const mainWindow = this.getMainWindow();

    // 浮层默认占屏幕约 50% 宽、60% 高，位于右下角
    const winW = Math.floor(screenW * 0.5);
    const winH = Math.floor(screenH * 0.6);
    const x = workArea.x + screenW - winW - 20;
    const y = workArea.y + screenH - winH - 40;

    this.imageWindow = new BrowserWindow({
      x,
      y,
      width: winW,
      height: winH,
      minWidth: 400,
      minHeight: 300,
      title: '影像件',
      autoHideMenuBar: true,
      alwaysOnTop: true,
      webPreferences: {
        nodeIntegration: true,
        contextIsolation: false,
        webSecurity: true
      },
      icon: path.join(__dirname, 'assets/icon.png')
    });

    // 注入通信脚本，让页面B可以发送消息
    this._injectBridgeScript(this.imageWindow, mainWindow);

    this.loadUrl(this.imageWindow, imageUrl);
    this.imageWindow.setMenuBarVisibility(false);

    this.imageWindow.on('closed', () => {
      this.imageWindow = null;
      this.logger.debug('Image window closed (overlay)');
      // 通知主窗口页面B已关闭
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('page-b-closed');
      }
    });

    this.logger.info('Image window created as overlay', { x, y, width: winW, height: winH });
  }

  /**
   * 向窗口注入通信桥脚本
   * 让页面B可以发送消息给页面A
   */
  _injectBridgeScript(win, mainWindow) {
    try {
      // 等待页面加载完成后注入脚本
      win.webContents.once('did-finish-load', () => {
        try {
          const bridgeScript = `
            (function() {
              if (window.__CACP_BRIDGE_PAGE_B_INJECTED__) return;
              window.__CACP_BRIDGE_PAGE_B_INJECTED__ = true;

              console.log('[Page B] CACP Shell 通信桥初始化');

              // 创建 BroadcastChannel（与 main.html 同源通信）
              let bcChannel = null;
              try {
                bcChannel = new BroadcastChannel('cacp-app-channel');
                console.log('[Page B] BroadcastChannel 已创建');

                // 监听来自 main.html 的消息
                bcChannel.onmessage = (event) => {
                  console.log('[Page B] BroadcastChannel 收到消息:', event.data);
                  if (event.data && event.data.type === 'DATA_FROM_A') {
                    window.dispatchEvent(new CustomEvent('cacp-data-from-a', {
                      detail: event.data.payload
                    }));
                  }
                };

                // 通知 main.html 页面B已准备好
                setTimeout(() => {
                  bcChannel.postMessage({ type: 'PAGE_B_READY' });
                }, 500);
              } catch (e) {
                console.warn('[Page B] BroadcastChannel 创建失败:', e.message);
              }

              // 通过 Electron IPC 发送消息给 main.html
              function sendToMainWindow(data) {
                try {
                  require('electron').ipcRenderer.send('message-to-page-a', data);
                } catch (e) {
                  console.warn('[Page B] IPC 发送失败:', e.message);
                }
              }

              // 通过 BroadcastChannel 发送消息给 main.html
              function sendViaBroadcast(data) {
                if (bcChannel) {
                  bcChannel.postMessage({ type: 'DATA_FROM_B', payload: data });
                }
                // 同时通过 IPC 发送作为备份
                sendToMainWindow(data);
              }

              // 创建全局控制函数 - 页面B调用这些函数来发送消息
              window.CACP_PAGE_B = {
                // 通过 BroadcastChannel + IPC 发送消息给页面A
                sendToPageA: function(data) {
                  console.log('[Page B] sendToPageA 被调用:', data);
                  sendViaBroadcast(data);
                },
                // 仅通过 IPC 发送消息给页面A
                sendToPageAIpc: function(data) {
                  console.log('[Page B] sendToPageAIpc 被调用:', data);
                  sendToMainWindow(data);
                }
              };

              // 提供给页面B调用的全局函数
              window.sendMessageToPageA = function(data) {
                console.log('[Page B] sendMessageToPageA 被调用:', data);
                sendViaBroadcast(data);
              };

              // 关闭页面B
              window.closeThisWindow = function() {
                console.log('[Page B] closeThisWindow 被调用');
                // 通知 main.html
                if (bcChannel) {
                  bcChannel.postMessage({ type: 'PAGE_B_CLOSED' });
                }
                sendToMainWindow({ type: 'PAGE_B_CLOSED' });
                // 关闭窗口
                const currentWindow = require('electron').remote?.getCurrentWindow();
                if (currentWindow) {
                  currentWindow.close();
                } else {
                  window.close();
                }
              };

              // 监听来自 Electron 的消息
              window.addEventListener('message', function(event) {
                if (event.data && event.data.type === 'CACP_MESSAGE_FROM_A') {
                  console.log('[Page B] 收到来自页面A的消息:', event.data.data);
                  window.dispatchEvent(new CustomEvent('cacp-message-from-a', {
                    detail: event.data.data
                  }));
                }
              });

              console.log('[Page B] 可用函数: sendMessageToPageA(data), CACP_PAGE_B.sendToPageA(data), closeThisWindow()');
              console.log('[Page B] 可监听事件: cacp-data-from-a, cacp-message-from-a');
            })();
          `;

          win.webContents.executeJavaScript(bridgeScript);
          this.logger.debug('Bridge script injected to image window');
        } catch (e) {
          this.logger.warn('Failed to inject bridge script to image window:', e.message);
        }
      });
    } catch (e) {
      this.logger.warn('Failed to setup bridge injection:', e.message);
    }
  }

  _destroyImageWindow() {
    if (this.imageWindow && !this.imageWindow.isDestroyed()) {
      this.imageWindow.destroy();
      this.imageWindow = null;
    }
  }

  /**
   * 关闭分屏展示（仅关闭影像件窗口，交易页面保留在主窗口）
   */
  closeSplitDisplay() {
    try {
      this._destroyImageWindow();
      this.logger.info('Split display closed');
      return { success: true };
    } catch (error) {
      this.errorHandler.handleError(error, 'closeSplitDisplay');
      return { success: false, error: error.message };
    }
  }

  /**
   * 影像件窗口是否存在
   */
  hasImageWindow() {
    return this.imageWindow && !this.imageWindow.isDestroyed();
  }

  /**
   * 向影像件窗口发送参数（交易页面调用，用于显示与当前交易对应的影像件）
   * @param {Object} params - 参数对象，如 { id: 'xxx', caseId: 'yyy' } 等
   */
  sendImageParam(params) {
    if (!this.imageWindow || this.imageWindow.isDestroyed()) return false;
    try {
      this.imageWindow.webContents.send('split-display-image-param', params);
      this.logger.debug('Image param sent to image window', { params });
      return true;
    } catch (error) {
      this.errorHandler.handleError(error, 'sendImageParam');
      return false;
    }
  }

  /**
   * 向影像件窗口（页面B）发送消息
   * @param {any} data - 要发送的消息数据
   */
  sendMessageToImageWindow(data) {
    if (!this.imageWindow || this.imageWindow.isDestroyed()) return false;
    try {
      this.imageWindow.webContents.send('message-from-page-a', data);
      this.logger.debug('Message sent to image window', { data });
      return true;
    } catch (error) {
      this.errorHandler.handleError(error, 'sendMessageToImageWindow');
      return false;
    }
  }

  /**
   * 设置影像件窗口的消息回调（当页面B发送消息给页面A时调用）
   * @param {Function} callback - 回调函数，接收消息数据
   */
  setMessageCallback(callback) {
    this.messageCallback = callback;
  }
}

module.exports = SplitDisplayManager;
