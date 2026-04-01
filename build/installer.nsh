!macro customUnInstall
  ; 删除当前用户下“开机启动”注册表项（同时处理 64 位和 32 位视图）
  ; Electron 在 64 位系统上通常会以 64 位视图写入 Run 键，
  ; 而 NSIS 安装包默认是 32 位视图，所以这里两个视图都删一遍以防残留。

  ; 64 位视图
  SetRegView 64
  DeleteRegValue HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Run" "${PRODUCT_NAME}"

  ; 32 位视图
  SetRegView 32
  DeleteRegValue HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Run" "${PRODUCT_NAME}"

  ; 删除启动文件夹中的快捷方式（使用产品名，避免硬编码）
  Delete "$SMSTARTUP\\${PRODUCT_NAME}.lnk"
!macroend

