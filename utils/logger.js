const fs = require('fs');
const path = require('path');
const os = require('os');

class Logger {
  constructor(options = {}) {
    this.logDir = path.join(os.homedir(), 'AppData', 'Roaming', 'tongshu-app', 'logs');
    this.maxFileSize = options.maxFileSize || 10 * 1024 * 1024; // 10MB
    this.maxFiles = options.maxFiles || 5; // 保留5个文件
    this.currentDate = new Date().toISOString().split('T')[0];
    this.logFile = path.join(this.logDir, `app-${this.currentDate}.log`);
    this.currentFileSize = 0;
    this.fileIndex = 0;
    this.ensureLogDir();
    this.loadCurrentFileInfo();
  }

  ensureLogDir() {
    try {
      if (!fs.existsSync(this.logDir)) {
        fs.mkdirSync(this.logDir, { recursive: true });
      }
    } catch (error) {
      console.error('Failed to create log directory:', error);
    }
  }

  loadCurrentFileInfo() {
    try {
      if (fs.existsSync(this.logFile)) {
        const stats = fs.statSync(this.logFile);
        this.currentFileSize = stats.size;
        
        // 检查是否需要轮转
        if (this.currentFileSize >= this.maxFileSize) {
          this.rotateLogFile();
        }
      }
    } catch (error) {
      console.error('Failed to load current file info:', error);
    }
  }

  rotateLogFile() {
    try {
      // 清理旧文件
      this.cleanOldLogFiles();
      
      // 生成新的文件名
      this.fileIndex++;
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      const newLogFile = path.join(this.logDir, `app-${this.currentDate}-${this.fileIndex}-${timestamp}.log`);
      
      // 如果当前文件存在，重命名它
      if (fs.existsSync(this.logFile)) {
        fs.renameSync(this.logFile, newLogFile);
      }
      
      // 重置文件大小
      this.currentFileSize = 0;
      
      console.log(`Log file rotated: ${newLogFile}`);
    } catch (error) {
      console.error('Failed to rotate log file:', error);
    }
  }

  cleanOldLogFiles() {
    try {
      const files = fs.readdirSync(this.logDir);
      const logFiles = files
        .filter(file => file.startsWith('app-') && file.endsWith('.log'))
        .map(file => ({
          name: file,
          path: path.join(this.logDir, file),
          stats: fs.statSync(path.join(this.logDir, file))
        }))
        .sort((a, b) => b.stats.mtime - a.stats.mtime); // 按修改时间排序，最新的在前
      
      // 删除超出数量限制的文件
      if (logFiles.length >= this.maxFiles) {
        const filesToDelete = logFiles.slice(this.maxFiles - 1);
        filesToDelete.forEach(file => {
          try {
            fs.unlinkSync(file.path);
            console.log(`Deleted old log file: ${file.name}`);
          } catch (error) {
            console.error(`Failed to delete log file ${file.name}:`, error);
          }
        });
      }
    } catch (error) {
      console.error('Failed to clean old log files:', error);
    }
  }

  checkAndRotate() {
    // 检查日期是否变化
    const today = new Date().toISOString().split('T')[0];
    if (today !== this.currentDate) {
      this.currentDate = today;
      this.fileIndex = 0;
      this.logFile = path.join(this.logDir, `app-${this.currentDate}.log`);
      this.currentFileSize = 0;
    }
    
    // 检查文件大小
    if (this.currentFileSize >= this.maxFileSize) {
      this.rotateLogFile();
    }
  }

  formatMessage(level, message, data = null) {
    const timestamp = new Date().toISOString();
    const dataStr = data ? ` | Data: ${JSON.stringify(data)}` : '';
    return `[${timestamp}] [${level}] ${message}${dataStr}`;
  }

  writeLog(level, message, data = null) {
    const formattedMessage = this.formatMessage(level, message, data);
    
    // 控制台输出
    console.log(formattedMessage);
    
    // 检查是否需要轮转
    this.checkAndRotate();
    
    // 文件输出
    try {
      fs.appendFileSync(this.logFile, formattedMessage + '\n');
      this.currentFileSize += Buffer.byteLength(formattedMessage + '\n', 'utf8');
    } catch (error) {
      console.error('Failed to write to log file:', error);
    }
  }

  info(message, data = null) {
    this.writeLog('INFO', message, data);
  }

  warn(message, data = null) {
    this.writeLog('WARN', message, data);
  }

  error(message, data = null) {
    this.writeLog('ERROR', message, data);
  }

  debug(message, data = null) {
    this.writeLog('DEBUG', message, data);
  }

  // 获取日志文件信息
  getLogFiles() {
    try {
      const files = fs.readdirSync(this.logDir);
      return files
        .filter(file => file.startsWith('app-') && file.endsWith('.log'))
        .map(file => {
          const filePath = path.join(this.logDir, file);
          const stats = fs.statSync(filePath);
          return {
            name: file,
            path: filePath,
            size: stats.size,
            created: stats.birthtime,
            modified: stats.mtime
          };
        })
        .sort((a, b) => b.modified - a.modified);
    } catch (error) {
      console.error('Failed to get log files:', error);
      return [];
    }
  }

  // 清理所有日志文件
  clearAllLogs() {
    try {
      const files = fs.readdirSync(this.logDir);
      const logFiles = files.filter(file => file.startsWith('app-') && file.endsWith('.log'));
      
      logFiles.forEach(file => {
        try {
          fs.unlinkSync(path.join(this.logDir, file));
          console.log(`Deleted log file: ${file}`);
        } catch (error) {
          console.error(`Failed to delete log file ${file}:`, error);
        }
      });
      
      // 重置当前文件信息
      this.currentFileSize = 0;
      this.fileIndex = 0;
      
      console.log('All log files cleared');
    } catch (error) {
      console.error('Failed to clear log files:', error);
    }
  }

  // 获取日志配置信息
  getConfig() {
    return {
      logDir: this.logDir,
      maxFileSize: this.maxFileSize,
      maxFiles: this.maxFiles,
      currentFile: this.logFile,
      currentFileSize: this.currentFileSize,
      fileIndex: this.fileIndex
    };
  }
}

// 全局错误处理
class ErrorHandler {
  constructor(logger) {
    this.logger = logger;
    this.setupGlobalErrorHandlers();
  }

  setupGlobalErrorHandlers() {
    // 捕获未处理的Promise拒绝
    process.on('unhandledRejection', (reason, promise) => {
      this.logger.error('Unhandled Promise Rejection', { reason, promise });
    });

    // 捕获未处理的异常
    process.on('uncaughtException', (error) => {
      this.logger.error('Uncaught Exception', { error: error.message, stack: error.stack });
    });
  }

  handleError(error, context = '') {
    const errorInfo = {
      message: error.message,
      stack: error.stack,
      context: context
    };
    
    this.logger.error(`Error in ${context}`, errorInfo);
    
    // 如果是关键错误，可以在这里添加用户通知
    if (context.includes('critical')) {
      // 可以发送通知给用户
    }
  }
}

module.exports = { Logger, ErrorHandler };
