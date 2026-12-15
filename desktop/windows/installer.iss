#ifndef AppVersion
  #error AppVersion must be supplied with /DAppVersion=<version>
#endif

[Setup]
AppId={{8B26A6D8-3DD2-4B60-91D2-1A823E1E2390}
AppName=Manafolio
AppVersion={#AppVersion}
AppPublisher=Manafolio
AppPublisherURL=https://github.com/batman-2099/manafolio
DefaultDirName={localappdata}\Programs\Manafolio
DefaultGroupName=Manafolio
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
OutputDir=..\..\build
OutputBaseFilename=Manafolio-Setup-windows-x64
SetupIconFile=..\..\build\Manafolio-windows\manafolio.ico
UninstallDisplayIcon={app}\manafolio.ico
UninstallDisplayName=Manafolio
LicenseFile=..\..\LICENSE
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
CloseApplications=no
RestartApplications=no

[Tasks]
Name: "desktopicon"; Description: "Create a desktop shortcut"; GroupDescription: "Additional shortcuts:"; Flags: unchecked

[Files]
Source: "..\..\build\Manafolio-windows\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\..\LICENSE"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
Name: "{group}\Manafolio"; Filename: "{app}\desktop\Manafolio.exe"; WorkingDir: "{app}"; IconFilename: "{app}\manafolio.ico"; AppUserModelID: "Manafolio.Desktop"
Name: "{userdesktop}\Manafolio"; Filename: "{app}\desktop\Manafolio.exe"; WorkingDir: "{app}"; IconFilename: "{app}\manafolio.ico"; AppUserModelID: "Manafolio.Desktop"; Tasks: desktopicon

[Run]
Filename: "{app}\desktop\Manafolio.exe"; Description: "Launch Manafolio"; Flags: nowait postinstall skipifsilent

[Code]
function RunningAppMessage(): String;
var
  Locator, Services, Processes, Process: Variant;
  Index: Integer;
  Executable: String;
begin
  Result := '';
  try
    Locator := CreateOleObject('WbemScripting.SWbemLocator');
    Services := Locator.ConnectServer('.', 'root\CIMV2');
    Processes := Services.ExecQuery('SELECT ExecutablePath FROM Win32_Process WHERE Name = ''Manafolio.exe'' OR Name = ''manafolio-server.exe''');
    for Index := 0 to Processes.Count - 1 do
    begin
      Process := Processes.ItemIndex(Index);
      Executable := '';
      if not VarIsNull(Process.ExecutablePath) then
        Executable := Process.ExecutablePath;
      if (Executable = '') or
         (CompareText(GetShortName(Executable), GetShortName(ExpandConstant('{app}\desktop\Manafolio.exe'))) = 0) or
         (CompareText(GetShortName(Executable), GetShortName(ExpandConstant('{app}\manafolio-server.exe'))) = 0) then
      begin
        Result := 'Manafolio is running or its process could not be inspected. Close Manafolio (including any elevated instance) and wait for it to finish saving, then try again. Setup will not force it to close.';
        Exit;
      end;
    end;
  except
    Result := 'Setup could not check whether Manafolio is running. Close Manafolio, ensure Windows Management Instrumentation is available, and try again.';
  end;
end;

const
  PayloadDirCount = 5;
var
  Payload: array[0..10] of String;
  RollbackDir: String;

procedure RestorePayload();
var
  Index: Integer;
  Saved, Target: String;
  Restored: Boolean;
begin
  if RollbackDir = '' then Exit;
  Restored := True;
  for Index := GetArrayLength(Payload) - 1 downto 0 do
  begin
    Saved := RollbackDir + '\' + ExtractFileName(Payload[Index]);
    if FileOrDirExists(Saved) then
    begin
      Target := ExtractFileDir(RollbackDir) + '\' + Payload[Index];
      (* Inno normally removes new files on abort. Move any remaining partial
         replacement aside before putting back the previous version. *)
      if FileOrDirExists(Target) then
        RenameFile(Target, Saved + '.partial');
      if not RenameFile(Saved, Target) then
        Restored := False;
    end;
  end;
  if Restored then
  begin
    if not DelTree(RollbackDir, True, True, True) then
      Log('Could not remove temporary payload: ' + RollbackDir);
  end else
    SuppressibleMsgBox('Setup could not restore all application files. The remaining original files are in ' + RollbackDir, mbError, MB_OK, IDOK);
  RollbackDir := '';
end;

procedure DeinitializeSetup();
begin
  RestorePayload();
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if (CurStep = ssPostInstall) and (RollbackDir <> '') then
  begin
    if not DelTree(RollbackDir, True, True, True) then
      Log('Could not remove previous payload: ' + RollbackDir);
    RollbackDir := '';
  end;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  PreviousPath, AppPath, Backup, Source: String;
  Index: Integer;
begin
  Result := RunningAppMessage();
  if Result <> '' then
    Exit;

  (* Only clean an installation registered by this installer at this path.
     Never delete app/backend wholesale: archive users can keep .env, database,
     models and backups there. Desktop user data lives outside {app}. *)
  if not RegQueryStringValue(HKCU,
    'Software\Microsoft\Windows\CurrentVersion\Uninstall\{8B26A6D8-3DD2-4B60-91D2-1A823E1E2390}_is1',
    'InstallLocation', PreviousPath) then
    Exit;
  AppPath := AddBackslash(ExpandConstant('{app}'));
  if (CompareText(AddBackslash(PreviousPath), AppPath) <> 0) or not DirExists(AppPath) then
    Exit;

  (* Same-volume renames only. Never reuse or delete an earlier recovery folder. *)
  Backup := AppPath + '.manafolio-rollback';
  if not CreateDir(Backup) then
  begin
    Result := 'Cannot create the upgrade backup. Check permissions and recover any previous files in ' + Backup + ' before retrying.';
    Exit;
  end;
  Payload[0] := 'desktop';
  Payload[1] := 'app\backend\src';
  Payload[2] := 'app\backend\node_modules';
  Payload[3] := 'app\frontend\dist';
  Payload[4] := 'app\shared';
  Payload[5] := 'manafolio-server.exe';
  Payload[6] := 'manafolio.ico';
  Payload[7] := 'app\backend\package.json';
  Payload[8] := 'app\backend\.env.example';
  Payload[9] := 'README.txt';
  Payload[10] := 'LICENSE';
  RollbackDir := Backup;
  for Index := 0 to GetArrayLength(Payload) - 1 do
  begin
    Source := AppPath + Payload[Index];
    if ((Index < PayloadDirCount) and DirExists(Source)) or
       ((Index >= PayloadDirCount) and FileExists(Source)) then
      if not RenameFile(Source, Backup + '\' + ExtractFileName(Source)) then
      begin
        RestorePayload();
        Result := 'Setup could not replace the old application payload. Close Manafolio and any programs using its installation files, then retry. Configuration and user data have not been removed.';
        Exit;
      end;
  end;
end;

function InitializeUninstall(): Boolean;
var
  Message: String;
begin
  Message := RunningAppMessage();
  Result := Message = '';
  if not Result then
    SuppressibleMsgBox(Message, mbError, MB_OK, IDOK);
end;
