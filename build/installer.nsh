!include "nsDialogs.nsh"
!include "LogicLib.nsh"
!include "WinMessages.nsh"

; ------------------------------------------------------------------
; 安装/卸载时默认展开详细日志（2026-10-06 用户要求，2026-10-08 再次强调）
;
; NSIS 默认把文件列表折叠起来，只显示一个进度条；出问题时（某个文件被占用
; 删不掉、覆盖失败）用户完全看不出卡在哪一步。show 让 Details 面板默认展开。
;
; ⚠️ 本软件**不再用静默安装**（`/S` 在实机上出过「提权进程秒退、安装根本没
;    发生、界面零反馈」的不可观测失败），所以这里对所有安装路径都生效。
;    出错时能直接看到卡在哪个文件，不必再去翻日志。
; ------------------------------------------------------------------
ShowInstDetails show
ShowUninstDetails show

; ------------------------------------------------------------------
; 安全安装目录保护与清单化卸载核心实现（2027-01-02）
;
; 1. 仅限所有用户安装（package.json build.nsis.perMachine = true）。
; 2. 用户若选择了一个非空目录（且不是本软件既有安装目录，如 Program Files
;    或装有其它文件的目录），自动在里面创建空子目录 `MS Rewards Auto`
;    （若同名子目录也非空且不是本软件，依次尝试 `MS Rewards Auto (2)`...）。
; 3. 卸载时彻底替换 electron-builder 默认的 `RMDir /r $INSTDIR`：
;    按打包期生成的 `install-manifest.txt` 逐项仅删清单内文件，子目录仅用
;    非递归 `RMDir` 清理空目录；根目录与系统受保护目录永不尝试移除。
; ------------------------------------------------------------------
!macro customHeader
  ShowInstDetails show
  !ifdef BUILD_UNINSTALLER
    ShowUninstDetails show
  !endif

  !ifndef BUILD_UNINSTALLER
    ; 去掉路径末尾多余的 `\`（保留盘符根如 `C:`）
    Function StripTrailingSlash
      Exch $0
      Push $1
      Push $2
      loop_strip:
        StrLen $1 $0
        ${If} $1 <= 2
          Goto done_strip
        ${EndIf}
        IntOp $1 $1 - 1
        StrCpy $2 $0 1 $1
        ${If} $2 == "\"
          StrCpy $0 $0 $1
          Goto loop_strip
        ${EndIf}
      done_strip:
      Pop $2
      Pop $1
      Exch $0
    FunctionEnd

    ; 检测目录是否非空（忽略 `.` 与 `..`）：压栈 "1" = 非空，"0" = 空或不存在
    Function IsDirNonEmpty
      Exch $0
      Push $1
      Push $2
      Push $3
      StrCpy $3 "0"
      IfFileExists "$0\*.*" 0 done_nonempty
      FindFirst $1 $2 "$0\*.*"
      loop_nonempty:
        ${If} $2 == ""
          Goto close_nonempty
        ${EndIf}
        ${If} $2 != "."
        ${AndIf} $2 != ".."
          StrCpy $3 "1"
          Goto close_nonempty
        ${EndIf}
        FindNext $1 $2
        Goto loop_nonempty
      close_nonempty:
        FindClose $1
      done_nonempty:
      StrCpy $0 $3
      Pop $3
      Pop $2
      Pop $1
      Exch $0
    FunctionEnd

    ; 是否为本软件既有安装目录（存在主程序或安装清单）：压栈 "1" / "0"
    Function IsExistingAppDir
      Exch $0
      Push $1
      StrCpy $1 "0"
      ${If} ${FileExists} "$0\${APP_EXECUTABLE_FILENAME}"
      ${OrIf} ${FileExists} "$0\install-manifest.txt"
        StrCpy $1 "1"
      ${EndIf}
      StrCpy $0 $1
      Pop $1
      Exch $0
    FunctionEnd

    ; 确保 $INSTDIR 安全：非空且非本软件既有目录时，在内部创建空子目录
    Function EnsureSafeInstDir
      Push $0
      Push $1
      Push $2
      Push $3

      Push $INSTDIR
      Call StripTrailingSlash
      Pop $INSTDIR

      ; 已是本软件既有安装目录 → 保留原地覆盖升级
      Push $INSTDIR
      Call IsExistingAppDir
      Pop $0
      ${If} $0 == "1"
        Goto done_safe_dir
      ${EndIf}

      ; 目录不存在或完全为空 → 保持原样（后续 electron-builder instFilesPre 会补应用名）
      Push $INSTDIR
      Call IsDirNonEmpty
      Pop $0
      ${If} $0 == "0"
        Goto done_safe_dir
      ${EndIf}

      ; 非空目录且不是本软件既有目录 → 在其中创建空子目录
      StrCpy $2 "$INSTDIR\${APP_FILENAME}"
      Push $2
      Call IsExistingAppDir
      Pop $0
      Push $2
      Call IsDirNonEmpty
      Pop $3
      ${If} $0 == "1"
      ${OrIf} $3 == "0"
        StrCpy $INSTDIR $2
        CreateDirectory "$INSTDIR"
        Goto done_safe_dir
      ${EndIf}

      StrCpy $1 2
      ${DoWhile} $1 <= 99
        StrCpy $2 "$INSTDIR\${APP_FILENAME} ($1)"
        Push $2
        Call IsExistingAppDir
        Pop $0
        Push $2
        Call IsDirNonEmpty
        Pop $3
        ${If} $0 == "1"
        ${OrIf} $3 == "0"
          StrCpy $INSTDIR $2
          CreateDirectory "$INSTDIR"
          ${Break}
        ${EndIf}
        IntOp $1 $1 + 1
      ${Loop}

      done_safe_dir:
      Pop $3
      Pop $2
      Pop $1
      Pop $0
    FunctionEnd

    ; 放在 MUI_PAGE_DIRECTORY 之后：静默校验/建空子目录，并立即 Abort 跳过空页
    Function EnsureSafeInstDirPage
      Call EnsureSafeInstDir
      Abort
    FunctionEnd
  !else
    Function un.StripTrailingSlash
      Exch $0
      Push $1
      Push $2
      loop_unstrip:
        StrLen $1 $0
        ${If} $1 <= 2
          Goto done_unstrip
        ${EndIf}
        IntOp $1 $1 - 1
        StrCpy $2 $0 1 $1
        ${If} $2 == "\"
          StrCpy $0 $0 $1
          Goto loop_unstrip
        ${EndIf}
      done_unstrip:
      Pop $2
      Pop $1
      Exch $0
    FunctionEnd

    ; 去除行尾 \r 与 \n
    Function un.TrimLineEndings
      Exch $0
      Push $1
      Push $2
      loop_trim:
        StrLen $1 $0
        ${If} $1 == 0
          Goto done_trim
        ${EndIf}
        IntOp $1 $1 - 1
        StrCpy $2 $0 1 $1
        ${If} $2 == "$\r"
        ${OrIf} $2 == "$\n"
          StrCpy $0 $0 $1
          Goto loop_trim
        ${EndIf}
      done_trim:
      Pop $2
      Pop $1
      Exch $0
    FunctionEnd

    ; 校验清单相对路径合法性（禁绝对路径、禁盘符/通配符、禁 .. 越界段）
    Function un.IsSafeRelPath
      Exch $0
      Push $1
      Push $2
      Push $3
      Push $4
      StrCpy $4 "0"

      StrLen $1 $0
      ${If} $1 == 0
        Goto done_safe_rel
      ${EndIf}

      ; 禁止以 \ 或 / 开头
      StrCpy $2 $0 1
      ${If} $2 == "\"
      ${OrIf} $2 == "/"
        Goto done_safe_rel
      ${EndIf}

      ; 逐字符检查非法字符 (: * ?) 以及按 \ / 拆分检查 .. 段
      StrCpy $1 0
      StrCpy $3 ""
      StrLen $R9 $0
      ${DoWhile} $1 < $R9
        StrCpy $2 $0 1 $1
        ${If} $2 == ":"
        ${OrIf} $2 == "*"
        ${OrIf} $2 == "?"
          Goto done_safe_rel
        ${EndIf}
        ${If} $2 == "\"
        ${OrIf} $2 == "/"
          ${If} $3 == ".."
          ${OrIf} $3 == ""
            Goto done_safe_rel
          ${EndIf}
          StrCpy $3 ""
        ${Else}
          StrCpy $3 "$3$2"
        ${EndIf}
        IntOp $1 $1 + 1
      ${Loop}

      ${If} $3 == ".."
      ${OrIf} $3 == ""
        Goto done_safe_rel
      ${EndIf}

      StrCpy $4 "1"
      done_safe_rel:
      StrCpy $0 $4
      Pop $4
      Pop $3
      Pop $2
      Pop $1
      Exch $0
    FunctionEnd

    ; 受保护的系统目录 / 根目录绝不调用 RMDir
    Function un.IsProtectedDir
      Exch $0
      Push $1
      Push $2
      Push $0
      Call un.StripTrailingSlash
      Pop $0

      StrCpy $2 "0"
      StrLen $1 $0
      ${If} $1 <= 2
        StrCpy $2 "1"
        Goto done_prot
      ${EndIf}

      Push $PROGRAMFILES
      Call un.StripTrailingSlash
      Pop $1
      StrCmp $0 $1 mark_prot

      Push $PROGRAMFILES32
      Call un.StripTrailingSlash
      Pop $1
      StrCmp $0 $1 mark_prot

      Push $PROGRAMFILES64
      Call un.StripTrailingSlash
      Pop $1
      StrCmp $0 $1 mark_prot

      Push $WINDIR
      Call un.StripTrailingSlash
      Pop $1
      StrCmp $0 $1 mark_prot

      Push $SYSDIR
      Call un.StripTrailingSlash
      Pop $1
      StrCmp $0 $1 mark_prot

      Push $DESKTOP
      Call un.StripTrailingSlash
      Pop $1
      StrCmp $0 $1 mark_prot

      Push $DOCUMENTS
      Call un.StripTrailingSlash
      Pop $1
      StrCmp $0 $1 mark_prot

      Push $PROFILE
      Call un.StripTrailingSlash
      Pop $1
      StrCmp $0 $1 mark_prot

      Push $APPDATA
      Call un.StripTrailingSlash
      Pop $1
      StrCmp $0 $1 mark_prot

      Push $LOCALAPPDATA
      Call un.StripTrailingSlash
      Pop $1
      StrCmp $0 $1 mark_prot

      Push $COMMONFILES
      Call un.StripTrailingSlash
      Pop $1
      StrCmp $0 $1 mark_prot

      Push $COMMONFILES64
      Call un.StripTrailingSlash
      Pop $1
      StrCmp $0 $1 mark_prot

      Goto done_prot
      mark_prot:
        StrCpy $2 "1"
      done_prot:
      StrCpy $0 $2
      Pop $2
      Pop $1
      Exch $0
    FunctionEnd

    ; 清单化安全卸载：仅删除清单内文件与变空的子目录；严禁 RMDir /r $INSTDIR
    Function un.RemoveManifestFiles
      Push $R0
      Push $R1
      Push $R2
      Push $R3
      Push $R4
      Push $R9

      ; 切出当前目录，避免自身句柄锁住 $INSTDIR
      SetOutPath $TEMP

      ${If} ${FileExists} "$INSTDIR\install-manifest.txt"
        DetailPrint "按安装清单移除程序文件（清单外的个人文件将完整保留）..."
        FileOpen $R0 "$INSTDIR\install-manifest.txt" r
        ${If} $R0 != ""
          loop_manifest:
            ClearErrors
            FileReadUTF16LE $R0 $R1
            ${If} ${Errors}
              Goto close_manifest
            ${EndIf}
            Push $R1
            Call un.TrimLineEndings
            Pop $R1
            ${If} $R1 == ""
              Goto loop_manifest
            ${EndIf}
            StrCpy $R2 $R1 2
            StrCpy $R3 $R1 "" 2
            Push $R3
            Call un.IsSafeRelPath
            Pop $R4
            ${If} $R4 != "1"
              DetailPrint "已跳过非法清单项：$R1"
              Goto loop_manifest
            ${EndIf}
            ${If} $R2 == "F|"
              ClearErrors
              Delete "$INSTDIR\$R3"
              ${If} ${Errors}
                Delete /REBOOTOK "$INSTDIR\$R3"
              ${EndIf}
            ${ElseIf} $R2 == "D|"
              ; 非递归删除：目录里若混入用户文件将自动保留
              RMDir "$INSTDIR\$R3"
            ${EndIf}
            Goto loop_manifest
          close_manifest:
            FileClose $R0
        ${EndIf}
        Delete "$INSTDIR\install-manifest.txt"
        Delete "$INSTDIR\uninstallerIcon.ico"
        ClearErrors
        Delete "$INSTDIR\${UNINSTALL_FILENAME}"
        ${If} ${Errors}
          Delete /REBOOTOK "$INSTDIR\${UNINSTALL_FILENAME}"
        ${EndIf}
      ${Else}
        DetailPrint "未找到安装清单（install-manifest.txt），为保护目录内其他文件，仅移除核心程序文件，不删除整个目录。"
        Delete "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
        Delete "$INSTDIR\uninstallerIcon.ico"
        Delete "$INSTDIR\resources\app.asar"
        RMDir "$INSTDIR\resources"
        ClearErrors
        Delete "$INSTDIR\${UNINSTALL_FILENAME}"
        ${If} ${Errors}
          Delete /REBOOTOK "$INSTDIR\${UNINSTALL_FILENAME}"
        ${EndIf}
      ${EndIf}

      ; 仅在目标非系统/根目录且完全为空时移除 $INSTDIR 本身
      Push $INSTDIR
      Call un.IsProtectedDir
      Pop $R4
      ${If} $R4 == "1"
        DetailPrint "已保护系统/根目录，不移除目录本身：$INSTDIR"
      ${Else}
        ClearErrors
        RMDir "$INSTDIR"
      ${EndIf}

      Pop $R9
      Pop $R4
      Pop $R3
      Pop $R2
      Pop $R1
      Pop $R0
    FunctionEnd
  !endif
!macroend

; 目录选择页之后插入静默安全校验（非空非本软件目录自动创建空子目录）
!macro customPageAfterChangeDir
  Page custom EnsureSafeInstDirPage
!macroend

; 静默安装路径同样执行安全目录保护
!macro customInit
  ${If} ${Silent}
    Call EnsureSafeInstDir
  ${EndIf}
!macroend

; 彻底替换 electron-builder 默认的 `RMDir /r $INSTDIR`
!macro customRemoveFiles
  Call un.RemoveManifestFiles
!macroend

; ------------------------------------------------------------------
; 安装完成后拉起新版本（**仅限用户手动选择静默安装的那条路径**）
;
; ⚠️ 2026-10-08 现状：软件内点「安装」走的是**普通权限 shell.openPath**，
;    安装包自己弹 UAC、用户手点一路完成（与用户手动双击完全一致）。
;    这种交互式安装由 electron-builder 自带的完成页「运行」按钮负责拉起
;    （走 StdUtils.ExecShellAsUser，不带管理员权限）。
;    本段只保留给「用户自己右键安装包 → 选静默安装」——
;    静默模式不走完成页，装完就悄无声息，需要这里兜一下。
;    **交互模式下绝不执行本段**，否则会和完成页的「运行」把程序开两遍。
;
; 为什么用 ExecShell 而不是 Exec：Exec 会继承安装包的管理员权限，导致软件
;    长期以管理员身份运行（不该这样）；ExecShell "open" 走 ShellExecute，
;    由资源管理器按当前用户环境拉起。
; ------------------------------------------------------------------
!macro customInstall
  ${If} ${Silent}
    ExecShell "open" "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
  ${EndIf}
!macroend

; ------------------------------------------------------------------
; 自定义卸载欢迎页：复选框决定是否删除个人数据
; （默认不勾选 = 保留数据；覆盖安装升级时旧卸载器以 /S --updated
;   静默执行，页面不显示，$unDeleteMyData 保持 0，绝不会误删数据）
;
; 注意：本文件被 electron-builder 前置到脚本最顶部（早于 MUI2），
; 所以不能使用 MUI_HEADER_TEXT 宏——页眉文字在页面 Pre 回调里
; 按 MUI2 固定控件 ID（1219 标题 / 1220 副标题）运行时写入。
; ------------------------------------------------------------------

!ifdef BUILD_UNINSTALLER
Var unDataDialog
Var unDeleteDataCheck
Var unDeleteMyData
!endif

; un.onInit 末尾插入：默认保留数据；显式带 --delete-app-data 时删除
!macro customUnInit
  StrCpy $unDeleteMyData "0"
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "--delete-app-data" $R1
  ${IfNot} ${Errors}
    StrCpy $unDeleteMyData "1"
  ${EndIf}
!macroend

; 替换 electron-builder 默认的卸载欢迎页
!macro customUnWelcomePage
  UninstPage custom un.UnDataPagePre un.UnDataPageLeave
!macroend

!ifdef BUILD_UNINSTALLER
Function un.UnDataPagePre
  ; 页眉（MUI2 现代界面固定控件 ID）
  GetDlgItem $R0 $HWNDPARENT 1219
  SendMessage $R0 ${WM_SETTEXT} 0 "STR:卸载 MS Rewards Auto"
  GetDlgItem $R1 $HWNDPARENT 1220
  SendMessage $R1 ${WM_SETTEXT} 0 "STR:选择是否同时删除您的个人数据"

  nsDialogs::Create 1018
  Pop $unDataDialog
  ${If} $unDataDialog == error
    Abort
  ${EndIf}

  ${NSD_CreateLabel} 0 0 100% 60u \
    "欢迎使用 MS Rewards Auto 卸载向导。$\r$\n$\r$\n点击「卸载」将按安装清单移除程序文件，清单外的个人文件与非空目录将完整保留。您的账户数据（加密保险库、登录态与各项设置）默认保留在本机，以后重新安装可继续使用。"
  Pop $0

  ${NSD_CreateCheckbox} 0 68u 100% 14u \
    "同时删除我的账户数据（保险库、账户登录态与全部设置），此操作不可恢复"
  Pop $unDeleteDataCheck
  ${NSD_SetState} $unDeleteDataCheck ${BST_UNCHECKED}

  nsDialogs::Show
FunctionEnd

Function un.UnDataPageLeave
  ${NSD_GetState} $unDeleteDataCheck $0
  ${If} $0 == ${BST_CHECKED}
    StrCpy $unDeleteMyData "1"
  ${Else}
    StrCpy $unDeleteMyData "0"
  ${EndIf}
FunctionEnd
!endif

; 卸载主 Section 内：按复选框状态删除 Roaming 下的数据目录。
; 路径集合与 electron-builder 模板内置的删除块保持一致。
!macro customUnInstall
  ${If} $unDeleteMyData == "1"
    ${If} $installMode == "all"
      SetShellVarContext current
    ${EndIf}
    RMDir /r "$APPDATA\${APP_FILENAME}"
    !ifdef APP_PRODUCT_FILENAME
      RMDir /r "$APPDATA\${APP_PRODUCT_FILENAME}"
    !endif
    !ifdef APP_PACKAGE_NAME
      RMDir /r "$APPDATA\${APP_PACKAGE_NAME}"
    !endif
    ${If} $installMode == "all"
      SetShellVarContext all
    ${EndIf}
  ${EndIf}
!macroend
