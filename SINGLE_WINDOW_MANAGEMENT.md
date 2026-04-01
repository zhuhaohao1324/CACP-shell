# 🪟 单窗口管理改进总结

## 📋 概述

本次改进确保了应用始终只有一个主窗口实例，防止重复打开多个窗口，提升了用户体验和应用稳定性。

## 🔧 主要改进

### **1. 单实例锁定机制**

#### **应用级单例**
- ✅ **单实例锁**：使用 `app.requestSingleInstanceLock()` 确保应用只有一个实例
- ✅ **重复启动处理**：尝试启动第二个实例时，显示第一个实例的窗口
- ✅ **优雅退出**：检测到重复实例时优雅退出

```javascript
const gotTheLock = app.requestSingleInstanceLock();

if (!gotTheLock) {
  logger.info('Another instance is already running, quitting');
  app.quit();
} else {
  app.on('second-instance', (event, commandLine, workingDirectory) => {
    logger.info('Second instance attempted, showing existing window');
    showMainWindow();
  });
}
```

### **2. 窗口生命周期管理**

#### **窗口创建检查**
- ✅ **存在性检查**：创建窗口前检查是否已存在
- ✅ **状态验证**：验证窗口是否已被销毁
- ✅ **智能显示**：存在时直接显示并聚焦，不存在时创建新窗口

```javascript
function createMainWindow() {
  // 如果主窗口已存在，直接显示并聚焦
  if (mainWindow && !mainWindow.isDestroyed()) {
    logger.debug('Main window already exists, showing and focusing');
    mainWindow.show();
    mainWindow.focus();
    return mainWindow;
  }
  // ... 创建新窗口
}
```

#### **窗口销毁清理**
- ✅ **引用清理**：窗口销毁时清理全局引用
- ✅ **事件监听**：监听 `closed` 事件确保正确清理
- ✅ **状态重置**：销毁后将 `mainWindow` 设为 `null`

```javascript
mainWindow.on('closed', () => {
  logger.info('Main window closed and destroyed');
  mainWindow = null;
});
```

### **3. 安全窗口显示函数**

#### **统一显示逻辑**
- ✅ **状态检查**：显示前检查窗口状态
- ✅ **自动创建**：窗口不存在时自动创建
- ✅ **错误处理**：显示过程中的错误处理

```javascript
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
```

### **4. 全面更新调用点**

#### **托盘菜单**
- ✅ **显示主窗口**：使用 `showMainWindow()` 替代直接调用
- ✅ **配置页面**：先确保窗口存在再加载页面
- ✅ **双击托盘**：统一使用安全显示函数

#### **悬浮框交互**
- ✅ **双击悬浮框**：使用安全显示函数
- ✅ **右键菜单**：所有菜单项都使用统一逻辑
- ✅ **IPC通信**：所有IPC调用都使用安全函数

#### **应用激活**
- ✅ **macOS激活**：激活时检查窗口状态
- ✅ **智能显示**：有窗口时显示，无窗口时创建

## 📊 改进效果

### **用户体验提升**
- ✅ **无重复窗口**：永远不会出现多个主窗口
- ✅ **快速响应**：重复操作时快速显示现有窗口
- ✅ **状态一致**：窗口状态始终保持一致

### **资源管理优化**
- ✅ **内存节省**：避免多个窗口实例占用内存
- ✅ **CPU优化**：减少重复窗口的渲染开销
- ✅ **事件清理**：正确的窗口销毁和事件清理

### **稳定性增强**
- ✅ **状态管理**：统一的窗口状态管理
- ✅ **错误恢复**：窗口创建失败时的恢复机制
- ✅ **日志追踪**：完整的窗口操作日志

## 🔍 技术细节

### **窗口状态检查**
```javascript
// 检查窗口是否存在且未被销毁
if (mainWindow && !mainWindow.isDestroyed()) {
  // 窗口存在，直接显示
} else {
  // 窗口不存在或已销毁，需要创建
}
```

### **单例模式实现**
```javascript
// 应用级单例
const gotTheLock = app.requestSingleInstanceLock();

// 窗口级单例
if (mainWindow && !mainWindow.isDestroyed()) {
  return mainWindow; // 返回现有窗口
}
```

### **资源清理**
```javascript
// 窗口销毁时清理引用
mainWindow.on('closed', () => {
  mainWindow = null;
});

// 应用退出时清理资源
app.on('before-quit', () => {
  if (floatingWindow) {
    floatingWindow.destroy();
  }
});
```

## 🚀 使用场景

### **正常使用**
- 用户双击应用图标 → 创建并显示主窗口
- 用户再次双击应用图标 → 显示现有窗口（不创建新窗口）
- 用户关闭窗口 → 窗口隐藏到托盘（不销毁）

### **异常情况**
- 窗口意外销毁 → 下次操作时自动重新创建
- 重复启动应用 → 显示现有实例窗口
- 系统激活应用 → 智能显示或创建窗口

## 📝 最佳实践

### **窗口操作**
- 始终使用 `showMainWindow()` 函数显示窗口
- 避免直接调用 `mainWindow.show()`
- 检查窗口状态后再进行操作

### **错误处理**
- 窗口操作失败时记录详细日志
- 提供降级方案（如回退到本地页面）
- 确保应用在窗口创建失败时仍能运行

### **性能优化**
- 避免频繁创建和销毁窗口
- 合理使用窗口的显示/隐藏
- 及时清理不需要的资源

---

**总结**：通过这次单窗口管理改进，应用现在具备了完善的窗口生命周期管理，确保始终只有一个主窗口实例，大大提升了用户体验和应用稳定性。

