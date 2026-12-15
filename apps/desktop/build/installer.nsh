; Opensteer's additions to electron-builder's one-click NSIS installer.

; Windows shows an app's notifications only through a Start Menu shortcut that carries its
; AppUserModelID. An update keeps the shortcuts already there, so one the person removed would
; silence Opensteer's notifications for good; every install puts it back.
!macro customInstall
  !ifndef DO_NOT_CREATE_START_MENU_SHORTCUT
    ${IfNot} ${FileExists} "$newStartMenuLink"
      !insertmacro createMenuDirectory
      CreateShortCut "$newStartMenuLink" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
      ClearErrors
      WinShell::SetLnkAUMI "$newStartMenuLink" "${APP_ID}"
    ${EndIf}
  !endif
!macroend
