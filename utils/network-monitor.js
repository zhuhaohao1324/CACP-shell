const { net } = require('electron');

class NetworkMonitor {
  constructor(logger) {
    this.logger = logger;
    this.isOnline = true;
    this.checkInterval = null;
    this.listeners = [];
  }

  async fetchWithTimeout(url, options = {}, timeoutMs = 10000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(url, {
        ...options,
        signal: controller.signal
      });
      return response;
    } finally {
      clearTimeout(timer);
    }
  }

  start() {
    this.logger.info('Starting network monitoring');
    
    // 初始检查
    this.checkNetworkStatus();
    
    // 定期检查网络状态
    this.checkInterval = setInterval(() => {
      this.checkNetworkStatus();
    }, 30000); // 每30秒检查一次

    // 监听系统网络状态变化
    if (net) {
      net.on('online', () => {
        this.handleNetworkChange(true);
      });

      net.on('offline', () => {
        this.handleNetworkChange(false);
      });
    }
  }

  stop() {
    this.logger.info('Stopping network monitoring');
    if (this.checkInterval) {
      clearInterval(this.checkInterval);
      this.checkInterval = null;
    }
  }

  async checkNetworkStatus() {
    try {
      // 尝试访问一个可靠的网站
      const response = await this.fetchWithTimeout(
        'https://www.google.com/favicon.ico',
        { method: 'HEAD' },
        5000
      );
      
      const wasOnline = this.isOnline;
      this.isOnline = response.ok;
      
      if (wasOnline !== this.isOnline) {
        this.handleNetworkChange(this.isOnline);
      }
    } catch (error) {
      const wasOnline = this.isOnline;
      this.isOnline = false;
      
      if (wasOnline !== this.isOnline) {
        this.handleNetworkChange(this.isOnline);
      }
      
      this.logger.debug('Network check failed', { error: error.message });
    }
  }

  handleNetworkChange(isOnline) {
    this.logger.info(`Network status changed: ${isOnline ? 'ONLINE' : 'OFFLINE'}`);
    
    // 通知所有监听器
    this.listeners.forEach(listener => {
      try {
        listener(isOnline);
      } catch (error) {
        this.logger.error('Error in network status listener', { error: error.message });
      }
    });
  }

  addListener(callback) {
    this.listeners.push(callback);
  }

  removeListener(callback) {
    const index = this.listeners.indexOf(callback);
    if (index > -1) {
      this.listeners.splice(index, 1);
    }
  }

  isNetworkAvailable() {
    return this.isOnline;
  }

  async testUrl(url) {
    try {
      const response = await this.fetchWithTimeout(url, { method: 'HEAD' }, 10000);
      return response.ok;
    } catch (error) {
      this.logger.warn(`URL test failed for ${url}`, { error: error.message });
      return false;
    }
  }
}

module.exports = NetworkMonitor;
