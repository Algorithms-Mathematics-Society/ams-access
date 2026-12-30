; The program and its web view need 64 bit Windows 10 or newer. On an older one
; everything would be installed and then not start, with an error of Windows.
; First when the installer opens, and again before the first file is copied for an
; installation without windows.
!include "WinVer.nsh"
!define MUI_CUSTOMFUNCTION_GUIINIT RefuseOlderWindows
Function RefuseOlderWindows
  ${If} ${AtLeastWin10}
  ${AndIf} ${RunningX64}
    Return
  ${EndIf}
  MessageBox MB_OK|MB_ICONSTOP "AMS Access needs Windows 10 or Windows 11, 64 bit." /SD IDOK
  SetErrorLevel 2
  Quit
FunctionEnd
!macro NSIS_HOOK_PREINSTALL
  Call RefuseOlderWindows
!macroend

; Puts back what an exam changed on this computer and could not put back
; itself, because it crashed: Task Manager, game capture, touchpad gestures and
; firewall rules. Only the app knows the values from before, so it has to run
; once more before its files go. packages/platform-rs, restore_before_removal.
;
; Not in an update: the new version does the same at its first start. The result
; does not matter, and after 20 seconds the uninstaller goes on without it.
!macro NSIS_HOOK_PREUNINSTALL
  ${If} $UpdateMode <> 1
    ; The template asks and closes the app too, but only after this hook.
    !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
    nsExec::Exec /TIMEOUT=20000 '"$INSTDIR\${MAINBINARYNAME}.exe" --restore-computer'
    Pop $0
  ${EndIf}
!macroend
