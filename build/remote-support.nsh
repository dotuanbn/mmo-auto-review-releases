!macro customUnInit
  IfFileExists "$INSTDIR\resources\remote-support\MmoRemoteSupport.exe" 0 remoteSupportClosed
  DetailPrint "Closing temporary MMO Auto Review support for maintenance."
  ClearErrors
  ExecWait '"$INSTDIR\resources\remote-support\MmoRemoteSupport.exe" --stop-for-maintenance' $0
  IfErrors remoteSupportFailed
  IntCmp $0 0 remoteSupportClosed remoteSupportFailed remoteSupportFailed
remoteSupportFailed:
  SetErrorLevel 1
  Abort "Could not close MMO Auto Review remote support. Stop the support session and retry."
remoteSupportClosed:
!macroend
