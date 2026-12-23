!ifndef BUILD_UNINSTALLER
  !ifdef MULTIUSER_INSTALLMODE_ALLOW_ELEVATION
    Var tungstnMachineTool
    Var tungstnTransaction
    Var tungstnMachineTarget
  !endif
!endif

!macro customHeader
  !ifndef BUILD_UNINSTALLER
    VIAddVersionKey /LANG=1033 TungstnInstaller "chat.tungstn.desktop/nsis/v2"
  !endif
!macroend

!macro tungstnRequireUserToken
  ${if} ${UAC_IsAdmin}
    SetErrorLevel 5
    Quit
  ${endif}
!macroend

!ifndef BUILD_UNINSTALLER
  !ifndef MULTIUSER_INSTALLMODE_ALLOW_ELEVATION
    ; Unsigned / Ed25519 builds are strictly per-user so machine-wide installs
    ; cannot be created without an Authenticode-signed uninstaller broker.
    !macro preInit
      ${if} ${UAC_IsAdmin}
        SetErrorLevel 5
        Quit
      ${endif}
      ${if} ${isForAllUsers}
        SetErrorLevel 5
        Quit
      ${endif}
    !macroend

    !macro customInit
      StrCpy $hasPerMachineInstallation "0"
      StrCpy $hasPerUserInstallation "1"
      !insertmacro setInstallModePerUser
    !macroend

    !macro customInstallMode
      StrCpy $isForceCurrentInstall "1"
    !macroend
  !endif
!endif

!ifdef MULTIUSER_INSTALLMODE_ALLOW_ELEVATION
; Use a fresh signed helper embedded in this installer. Create its temporary
; executable atomically with an administrator owner and protected DACL.
!macro tungstnExtractMachineTool
  ${ifNot} ${UAC_IsAdmin}
    SetErrorLevel 5
    Quit
  ${endif}
  ${if} $INSTDIR != "$PROGRAMFILES64\${APP_FILENAME}"
    MessageBox MB_OK|MB_ICONSTOP "Machine installation requires the Tungstn Desktop directory in Program Files." /SD IDOK
    SetErrorLevel 5
    Quit
  ${endif}
  StrCpy $tungstnMachineTarget "$PROGRAMFILES64\${APP_FILENAME}"
  System::Call 'ole32::CoCreateGuid(g .r0)i.r1'
  ${if} $1 != 0
    SetErrorLevel 5
    Quit
  ${endif}
  StrCpy $tungstnTransaction $0
  StrCpy $tungstnMachineTool "$SYSDIR\Tungstn-maintenance-$0.exe"
  System::Call 'advapi32::ConvertStringSecurityDescriptorToSecurityDescriptorW(w "O:BAG:BAD:P(A;;FA;;;BA)(A;;FA;;;SY)",i 1,*p .r0,p 0)i.r1'
  ${if} $1 == 0
    SetErrorLevel 5
    Quit
  ${endif}
  ; The x86 NSIS stub uses 12-byte SECURITY_ATTRIBUTES, even on x64 Windows.
  System::Call '*(i 12,p r0,i 0)p.r1'
  System::Call 'kernel32::CreateFileW(w "$tungstnMachineTool",i 0x40000000,i 0,p r1,i 1,i 0x80,p 0)p.r2'
  System::Free $1
  System::Call 'kernel32::LocalFree(p r0)'
  ${if} $2 == -1
    SetErrorLevel 5
    Quit
  ${endif}
  System::Call 'kernel32::CloseHandle(p r2)'
  ClearErrors
  File "/oname=$tungstnMachineTool" "${PROJECT_DIR}\dist\win-unpacked\resources\tungstn-system-helper.exe"
  IfErrors 0 +4
    Delete "$tungstnMachineTool"
    SetErrorLevel 5
    Quit
!macroend

!macro tungstnMaintenance OP
  ClearErrors
  ExecWait '"$tungstnMachineTool" machine-maintenance ${OP} "$tungstnTransaction"' $R0
  ${if} ${Errors}
  ${orIf} $R0 != 0
    ExecWait '"$tungstnMachineTool" machine-maintenance discard "$tungstnTransaction"'
    Delete "$tungstnMachineTool"
    MessageBox MB_OK|MB_ICONSTOP "The machine installation could not be verified or replaced. Close Tungstn and check the installation directory permissions." /SD IDOK
    SetErrorLevel 5
    Quit
  ${endif}
!macroend

!macro tungstnBeginMachineInstall
  !ifndef APP_BUILD_DIR
    !error "A machine installation requires an embedded x64 payload."
  !endif
  !insertmacro tungstnExtractMachineTool
  ${if} ${isUpdated}
    !insertmacro tungstnMaintenance "begin-upgrade"
  ${else}
    !insertmacro tungstnMaintenance "begin"
  ${endif}
  StrCpy $INSTDIR "$PROGRAMFILES64\.tungstn-install-$tungstnTransaction"
!macroend

!macro tungstnCommitMachineInstall
  StrCpy $appExe "$tungstnMachineTarget\${APP_EXECUTABLE_FILENAME}"
  CreateShortCut "$INSTDIR\machine-start-menu.lnk" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
  WinShell::SetLnkAUMI "$INSTDIR\machine-start-menu.lnk" "${APP_ID}"
  ; Move out of the stage before the helper renames it into place.
  SetOutPath $SYSDIR
  ${if} ${isUpdated}
    !insertmacro tungstnMaintenance "commit-upgrade"
  ${else}
    !insertmacro tungstnMaintenance "commit"
  ${endif}
  Delete "$tungstnMachineTool"
  StrCpy $INSTDIR "$tungstnMachineTarget"
  SetOutPath $INSTDIR
!macroend
!else
!macro tungstnBeginMachineInstall
  SetErrorLevel 5
  Quit
!macroend

!macro tungstnCommitMachineInstall
  SetErrorLevel 5
  Quit
!macroend
!endif
