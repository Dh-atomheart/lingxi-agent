Dim shell, fso, folder, cmd
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
folder = fso.GetParentFolderName(WScript.ScriptFullName)
cmd = "cmd.exe /d /c " & Chr(34) & Chr(34) & folder & "\start-desktop.cmd" & Chr(34) & Chr(34)
shell.Run cmd, 0, False
