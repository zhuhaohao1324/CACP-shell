class ConfigValidator {
  constructor(logger) {
    this.logger = logger;
  }

  validateUrl(url) {
    if (!url || typeof url !== 'string') {
      return { valid: false, error: 'URL must be a non-empty string' };
    }

    // 检查是否是有效的URL格式
    try {
      if (url.startsWith('http')) {
        new URL(url);
      } else if (!url.startsWith('renderer/') && !url.startsWith('./') && !url.startsWith('../')) {
        return { valid: false, error: 'Invalid file path format' };
      }
    } catch (error) {
      return { valid: false, error: 'Invalid URL format' };
    }

    return { valid: true };
  }

  validateUpdateFeedUrl(url) {
    if (!url || typeof url !== 'string') {
      return { valid: false, error: 'Update feed URL must be a non-empty string' };
    }

    const trimmed = url.trim();

    if (!trimmed.startsWith('http://') && !trimmed.startsWith('https://')) {
      return { valid: false, error: 'Update feed URL must start with http:// or https://' };
    }

    try {
      // eslint-disable-next-line no-new
      new URL(trimmed);
    } catch (error) {
      return { valid: false, error: 'Invalid update feed URL format' };
    }

    if (!trimmed.endsWith('/')) {
      return { valid: false, error: 'Update feed URL must end with a trailing slash (/)' };
    }

    return { valid: true };
  }

  validateLoginSuccessPatterns(patterns) {
    if (!Array.isArray(patterns)) {
      return { valid: false, error: 'Patterns must be an array' };
    }

    for (const pattern of patterns) {
      if (typeof pattern !== 'string' || pattern.trim().length === 0) {
        return { valid: false, error: 'Each pattern must be a non-empty string' };
      }
    }

    return { valid: true };
  }

  validateConfig(config) {
    const errors = [];

    // 验证登录URL
    const loginUrlValidation = this.validateUrl(config.loginUrl);
    if (!loginUrlValidation.valid) {
      errors.push(`Login URL: ${loginUrlValidation.error}`);
    }

    // 验证主页面URL
    const mainUrlValidation = this.validateUrl(config.mainUrl);
    if (!mainUrlValidation.valid) {
      errors.push(`Main URL: ${mainUrlValidation.error}`);
    }

    // 验证登录成功模式
    if (config.loginSuccessPatterns) {
      const patternsValidation = this.validateLoginSuccessPatterns(config.loginSuccessPatterns);
      if (!patternsValidation.valid) {
        errors.push(`Login Success Patterns: ${patternsValidation.error}`);
      }
    }

    // 验证布尔值
    if (typeof config.requireLoginOnStartup !== 'boolean') {
      errors.push('requireLoginOnStartup must be a boolean');
    }

    return {
      valid: errors.length === 0,
      errors: errors
    };
  }

  sanitizeConfig(config) {
    const sanitized = { ...config };

    // 清理URL
    if (sanitized.loginUrl) {
      sanitized.loginUrl = sanitized.loginUrl.trim();
    }
    if (sanitized.mainUrl) {
      sanitized.mainUrl = sanitized.mainUrl.trim();
    }

    // 清理登录成功模式
    if (sanitized.loginSuccessPatterns) {
      sanitized.loginSuccessPatterns = sanitized.loginSuccessPatterns
        .map(pattern => pattern.trim())
        .filter(pattern => pattern.length > 0);
    }

    // 确保布尔值
    sanitized.requireLoginOnStartup = Boolean(sanitized.requireLoginOnStartup);
    sanitized.autoUpdateOnStartup = Boolean(sanitized.autoUpdateOnStartup);

    return sanitized;
  }

  getDefaultConfig() {
    return {
      loginUrl: 'renderer/index.html',
      mainUrl: 'renderer/main.html',
      requireLoginOnStartup: true,
      loginSuccessPatterns: ['dashboard', 'main', 'home', 'success', 'welcome'],
      updateFeedUrl: 'http://127.0.0.1:3000/update/',
      autoUpdateOnStartup: true,
      isLoggedIn: false,
      userData: null
    };
  }
}

module.exports = ConfigValidator;
