const { BrowserWindow, screen } = require('electron');

class FloatingWindow {
  constructor() {
    this.window = null;
    this.isDragging = false;
    this.dragOffset = { x: 0, y: 0 };
    this.createWindow();
  }

  createWindow() {
    const { width, height } = screen.getPrimaryDisplay().workAreaSize;
    
    this.window = new BrowserWindow({
      width: 60,
      height: 60,
      x: width - 80,
      y: height - 80,
      frame: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      resizable: false,
      transparent: true,
      webPreferences: {
        nodeIntegration: true,
        contextIsolation: false
      }
    });

    this.window.loadFile('renderer/floating.html');
    
    // 设置窗口为可拖动
    this.setupDragging();
    
    // 窗口失去焦点时保持显示
    this.window.on('blur', () => {
      this.window.setAlwaysOnTop(true);
    });
  }

  setupDragging() {
    // 监听鼠标按下事件
    this.window.webContents.executeJavaScript(`
      const floatingElement = document.getElementById('floating-widget');
      let isDragging = false;
      let dragOffset = { x: 0, y: 0 };

      floatingElement.addEventListener('mousedown', (e) => {
        isDragging = true;
        dragOffset.x = e.clientX;
        dragOffset.y = e.clientY;
        floatingElement.style.cursor = 'grabbing';
        
        // 添加拖动时的视觉反馈
        floatingElement.style.transform = 'scale(1.1)';
        floatingElement.style.opacity = '0.8';
      });

      document.addEventListener('mousemove', (e) => {
        if (isDragging) {
          const { ipcRenderer } = require('electron');
          ipcRenderer.send('drag-floating-window', {
            x: e.screenX - dragOffset.x,
            y: e.screenY - dragOffset.y
          });
        }
      });

      document.addEventListener('mouseup', () => {
        if (isDragging) {
          isDragging = false;
          floatingElement.style.cursor = 'grab';
          
          // 恢复拖动时的视觉反馈
          floatingElement.style.transform = '';
          floatingElement.style.opacity = '';
        }
      });

      // 双击事件
      floatingElement.addEventListener('dblclick', () => {
        const { ipcRenderer } = require('electron');
        
        // 添加双击动画效果
        floatingElement.style.transform = 'scale(1.2)';
        setTimeout(() => {
          floatingElement.style.transform = '';
        }, 200);
        
        ipcRenderer.send('show-main-window');
      });

      // 右键菜单
      floatingElement.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        const { ipcRenderer } = require('electron');
        
        // 添加右键点击动画效果
        floatingElement.style.transform = 'scale(0.95)';
        setTimeout(() => {
          floatingElement.style.transform = '';
        }, 150);
        
        ipcRenderer.send('show-floating-context-menu');
      });

      // 鼠标进入和离开事件
      floatingElement.addEventListener('mouseenter', () => {
        floatingElement.style.transform = 'scale(1.15) translateY(-2px)';
      });

      floatingElement.addEventListener('mouseleave', () => {
        if (!isDragging) {
          floatingElement.style.transform = '';
        }
      });
    `);
  }

  show() {
    if (this.window) {
      this.window.show();
    }
  }

  hide() {
    if (this.window) {
      this.window.hide();
    }
  }

  destroy() {
    if (this.window) {
      this.window.destroy();
      this.window = null;
    }
  }

  moveTo(x, y) {
    if (this.window) {
      this.window.setPosition(x, y);
    }
  }
}

module.exports = FloatingWindow;
