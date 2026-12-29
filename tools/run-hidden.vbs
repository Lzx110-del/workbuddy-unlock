Option Explicit

Dim shell, fso, root, nodeExe, watcher
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

root = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))
watcher = fso.BuildPath(root, "tools\watch-changes.js")
nodeExe = shell.ExpandEnvironmentStrings("%ProgramFiles%\nodejs\node.exe")
If Not fso.FileExists(nodeExe) Then
  nodeExe = shell.ExpandEnvironmentStrings("%ProgramFiles(x86)%\nodejs\node.exe")
End If
If Not fso.FileExists(nodeExe) Then nodeExe = "node"

shell.Run """" & nodeExe & """ """ & watcher & """", 0, True
