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
