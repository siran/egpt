# Unit coverage for the launcher's WORKING-DIRECTORY GATE - the read-back that
# stands between step (d)'s grant and step (f)'s CreateProcessWithLogonW.
#
# THE LIVE FAILURE THIS REPRODUCES, measured on kg 2026-09-23 07:44:57. A ccode
# turn died and the being's chat showed "Sending failed":
#   warm: evicted ken:ccode:whatsapp:<chat> (turn failed: claude exited 1
#     mid-turn: + FullyQualifiedErrorId : sandbox-logon-launcher:
#     CreateProcessWithLogonW('egpt-sbx-05') failed for launching,
#     Win32 error 267)
# Win32 267 is ERROR_DIRECTORY; for CreateProcessWithLogonW that is what
# lpCurrentDirectory answers when the directory is not reachable BY THE TARGET
# USER. icacls on that conversation folder read:
#   reve\egpt-sbx-12:(OI)(CI)(M)      reve\egpt-sbx-13:(OI)(CI)(M)
#   reve\egpt-sbx-07:(OI)(CI)(M)      NT AUTHORITY\SYSTEM:(I)(OI)(CI)(F)
#   BUILTIN\Administrators:(I)(OI)(CI)(F)   reve\user:(I)(OI)(CI)(F)
# The LEASED account - egpt-sbx-05 - has no ACE on the folder it was handed as
# its cwd. Step (d) had just reported a grant on it. The three that ARE there
# are other leases' leftovers, and none of them is the account running.
#
# THE DEFECT: Grant-SandboxPoolAce reads the DACL BEFORE its write (the
# check-first fast path) and branches on icacls's EXIT CODE afterwards - and
# this repo measured on 2026-09-20 that icacls can exit 0, print "Successfully
# processed 1 files" and write no ACE at all. Nothing between (d) and (f) ever
# read the DACL back, so a grant that silently did not land was
# indistinguishable from one that did, and the launch went ahead into a
# directory the account could not enter. Revoke-SandboxPathAces was given the
# opposite rule the same day, in capitals - "THE DACL DECIDES, NOT THE EXIT
# CODE", read before and after - and the grant half never got it.
#
# NOTHING IN HERE TOUCHES THE OS, and that is a hard constraint, not a style
# choice - the live pool accounts, conversation folders and ACLs on this node
# are load-bearing. In the three ways this code can reach the OS:
#   - icacls.exe is shadowed by a SPY THAT NEVER FORWARDS (the stricter shape
#     setup\provision-service-account.Tests.ps1 uses; sandbox-account.Tests.ps1's
#     spy falls through when unarmed because that suite grants for real on
#     throwaway directories - this one must not, so there is no fall-through).
#   - every DACL is either BUILT IN MEMORY and injected through
#     Test-SandboxPathReachable's -Acl parameter, or READ - never written - off a
#     throwaway directory under $env:TEMP.
#   - the launcher itself cannot be dot-sourced (loading it leases a pool account
#     and launches a process), so its two gate statements are EXTRACTED from its
#     source and run, the same trick the launcher-grant describe in
#     setup\sandbox-account.Tests.ps1 uses. A copy pasted in here would pass
#     while the shipped launcher still launched blind, which is the exact defect
#     this covers.
# No pool account, no conversation folder and no real ACL is named anywhere
# below: every SID that stands in for a pool account is SYNTHETIC.
#
# NOT part of vitest -- `npm test` never runs a .ps1. Run it by hand:
#   Invoke-Pester -Script setup\sandbox-logon-launcher.Tests.ps1
# (Pester 3.4.0, the version Windows ships, hence `Should Be` and not `Should -Be`.)

# Declared BEFORE the dot-source: PowerShell resolves an unqualified command
# inside a dot-sourced function by walking that function's LEXICAL parent scope
# chain, i.e. the scope it was dot-sourced into.
$script:IcaclsSpy = New-Object System.Collections.Generic.List[object]
function icacls.exe {
  [void]$script:IcaclsSpy.Add(@($args))
  $global:LASTEXITCODE = 0
  return 'icacls spy: not executed'
}

. (Join-Path $PSScriptRoot 'sandbox-account.ps1')

$script:LauncherScript = Join-Path $PSScriptRoot 'sandbox-logon-launcher.ps1'
$script:LauncherLines = @(Get-Content -LiteralPath $script:LauncherScript)
$script:TempRoot = Join-Path $env:TEMP ('egpt-launcher-gate-test-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $script:TempRoot -Force | Out-Null

# SYNTHETIC SIDs, never resolved against this machine and never used on a real
# object: one standing in for the LEASED account (egpt-sbx-05 in the failure
# above) and three for the accounts whose leftover ACEs were on the folder.
$script:LeasedSid = New-Object System.Security.Principal.SecurityIdentifier('S-1-5-21-1111111111-2222222222-3333333333-1005')
$script:LeftoverSids = @(
  (New-Object System.Security.Principal.SecurityIdentifier('S-1-5-21-1111111111-2222222222-3333333333-1007')),
  (New-Object System.Security.Principal.SecurityIdentifier('S-1-5-21-1111111111-2222222222-3333333333-1012')),
  (New-Object System.Security.Principal.SecurityIdentifier('S-1-5-21-1111111111-2222222222-3333333333-1013'))
)
$script:LeasedName = 'egpt-sbx-05'
# What the conversation folder really looked like. Built in memory; the two
# well-known SIDs stand in for the inherited SYSTEM and Administrators entries
# (a rule built in memory cannot be marked inherited, and nothing here depends
# on that flag).
function New-FailingFolderAcl {
  $acl = New-Object System.Security.AccessControl.DirectorySecurity
  foreach ($sid in $script:LeftoverSids) {
    $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule(
          $sid, 'Modify', 'ContainerInherit,ObjectInherit', 'None', 'Allow')))
  }
  foreach ($wellKnown in @('S-1-5-18', 'S-1-5-32-544')) {
    $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule(
          (New-Object System.Security.Principal.SecurityIdentifier($wellKnown)), 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')))
  }
  return $acl
}
function New-AclAllowing([System.Security.Principal.SecurityIdentifier]$Sid, [string]$Rights) {
  $acl = New-Object System.Security.AccessControl.DirectorySecurity
  $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule(
        $Sid, $Rights, 'ContainerInherit,ObjectInherit', 'None', 'Allow')))
  return $acl
}
function New-GateTempDir {
  $p = Join-Path $script:TempRoot ([guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $p -Force | Out-Null
  return $p
}
# A SID this throwaway directory's OWN DACL already allows ReadAndExecute,
# whatever it happens to be on this node (a group, usually). Read, never
# written - which is how the positive on-disk case is proved without a single
# ACL write.
function Get-SidAlreadyOn([string]$Path) {
  $need = [int][System.Security.AccessControl.FileSystemRights]::ReadAndExecute
  $hit = @((Get-Acl -LiteralPath $Path).GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]) |
      Where-Object {
        $_.AccessControlType -eq [System.Security.AccessControl.AccessControlType]::Allow -and
        ([int]$_.FileSystemRights -band $need) -eq $need
      } | ForEach-Object { $_.IdentityReference })
  return $hit[0]
}
# Exactly ONE launcher line may match, or the extraction is lying about what
# the shipped script does. Same contract as sandbox-account.Tests.ps1's copy.
function Get-LauncherStatement([string]$Pattern) {
  $hits = @($script:LauncherLines | Where-Object { $_ -match $Pattern })
  if ($hits.Count -ne 1) { throw "expected exactly ONE launcher line matching /$Pattern/, found $($hits.Count)" }
  return $hits[0]
}
function Get-LauncherLineIndex([string]$Pattern) {
  $hits = @(0..($script:LauncherLines.Count - 1) | Where-Object { $script:LauncherLines[$_] -match $Pattern })
  if ($hits.Count -ne 1) { throw "expected exactly ONE launcher line matching /$Pattern/, found $($hits.Count)" }
  return $hits[0]
}
$script:GrantPattern = 'Grant-SandboxPoolAce -Path \$TargetFolder'
$script:GateDPattern = "Assert-SandboxPathReachable -Path \`$TargetFolder .*-Stage 'step \(d\)"
$script:GateFPattern = "Assert-SandboxPathReachable -Path \`$TargetFolder .*-Stage 'step \(f\)"
$script:LaunchPattern = '-WorkingDirectory \$sandboxCwd'
$script:ScrubCallPattern = '\$sandboxCwd = Clear-SandboxProfileContents'
$script:CwdGuardPattern = 'if \(-not \$sandboxCwd\)'
$script:SummaryPattern = 'Log \(Get-SandboxLaunchSummary '
# The guard that keeps PWD pointed at the `egpt` mount and off the Room.
$script:CwdInsideProfilePattern = 'if \(-not \$WorkingDirectory\.StartsWith\('

Describe 'REPRODUCE: the 2026-09-23 turn that launched into a cwd its leased account could not enter' {
  AfterEach { $script:IcaclsSpy.Clear() }

  It 'the measured DACL does NOT make the leased account reachable - the three ACEs on it belong to other leases' {
    # This is the whole failure in one assertion. Before the gate existed
    # nothing asked this question, so the answer - no - never stopped anything.
    $verdict = Test-SandboxPathReachable -Path 'C:\conversations\whatsapp\a-chat' -Sid $script:LeasedSid -Acl (New-FailingFolderAcl)

    $verdict.Reachable | Should Be $false
    # And it says WHO is on it instead, which is the diagnostic the live log
    # never had: on the real folder this printed the three other pool accounts.
    foreach ($leftover in $script:LeftoverSids) { $verdict.Reason | Should Match ([regex]::Escape($leftover.Value)) }
  }

  It 'the GATE REFUSES instead of letting the launch happen, and says the account, the folder and what was expected' {
    $folder = New-GateTempDir
    $threw = $null
    try {
      Assert-SandboxPathReachable -Path $folder -Sid $script:LeasedSid -AccountName $script:LeasedName -Stage 'step (f), the test'
    } catch { $threw = $_.Exception.Message }

    ($null -ne $threw) | Should Be $true
    $threw | Should Match ([regex]::Escape($script:LeasedName))
    $threw | Should Match ([regex]::Escape($folder))
    $threw | Should Match 'ReadAndExecute'
    # The error a turn now dies with names the one it used to die with, so an
    # operator reading either log lands in the same place.
    $threw | Should Match '267'
  }

  It 'REFUSING writes nothing - the fix never widens a grant to make the check pass' {
    # THE LOAD-BEARING RULE (setup\SANDBOX.md, and the launcher header): never
    # Everyone, never a parent directory, never a broader mask. A gate that
    # "repaired" the DACL would be a widening with extra steps.
    $folder = New-GateTempDir
    try { Assert-SandboxPathReachable -Path $folder -Sid $script:LeasedSid -AccountName $script:LeasedName -Stage 'step (f), the test' } catch { }

    $script:IcaclsSpy.Count | Should Be 0
  }

  It 'the SAME folder with the leased account really on it passes, and costs no write either' {
    $acl = New-FailingFolderAcl
    $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule(
          $script:LeasedSid, 'Modify', 'ContainerInherit,ObjectInherit', 'None', 'Allow')))

    $verdict = Test-SandboxPathReachable -Path 'C:\conversations\whatsapp\a-chat' -Sid $script:LeasedSid -Acl $acl

    $verdict.Reachable | Should Be $true
    $script:IcaclsSpy.Count | Should Be 0
  }
}

Describe 'Test-SandboxPathReachable (the read-back itself, against DACLs built in memory)' {
  It 'the Modify ACE step (d) writes is enough' {
    (Test-SandboxPathReachable -Path 'C:\x' -Sid $script:LeasedSid -Acl (New-AclAllowing $script:LeasedSid 'Modify')).Reachable | Should Be $true
  }

  It 'ReadAndExecute alone is enough - entering a cwd is not the same promise as writing in it' {
    # Deliberately NOT Modify: 267 is about whether the directory can be
    # ENTERED. Whether the exact (OI)(CI)(M) landed stays Grant-SandboxPoolAce's
    # own check, and the two questions are kept apart on purpose.
    (Test-SandboxPathReachable -Path 'C:\x' -Sid $script:LeasedSid -Acl (New-AclAllowing $script:LeasedSid 'ReadAndExecute')).Reachable | Should Be $true
  }

  It 'the traverse-only ancestor mask is NOT enough - it withholds read-data on purpose' {
    # (X,RA,RC) is what the provisioner puts on the ancestor chain so a being
    # can walk THROUGH a directory without listing it. A conversation folder
    # carrying only that is not a working directory, and must not read as one.
    $acl = New-AclAllowing $script:LeasedSid 'ExecuteFile, ReadAttributes, ReadPermissions'
    (Test-SandboxPathReachable -Path 'C:\x' -Sid $script:LeasedSid -Acl $acl).Reachable | Should Be $false
  }

  It 'a Deny for this SID beats an Allow for this SID' {
    $acl = New-AclAllowing $script:LeasedSid 'Modify'
    $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule(
          $script:LeasedSid, 'ReadData', 'ContainerInherit,ObjectInherit', 'None', 'Deny')))

    $verdict = Test-SandboxPathReachable -Path 'C:\x' -Sid $script:LeasedSid -Acl $acl

    $verdict.Reachable | Should Be $false
    $verdict.Reason | Should Match 'Deny'
  }

  It "another account's ACE is not this one's - which is exactly what the live folder had" {
    $acl = New-AclAllowing $script:LeftoverSids[0] 'Modify'
    (Test-SandboxPathReachable -Path 'C:\x' -Sid $script:LeasedSid -Acl $acl).Reachable | Should Be $false
  }

  It 'an empty DACL is not reachable, and says so rather than saying nothing' {
    $verdict = Test-SandboxPathReachable -Path 'C:\x' -Sid $script:LeasedSid -Acl (New-Object System.Security.AccessControl.DirectorySecurity)
    $verdict.Reachable | Should Be $false
    $verdict.Reason | Should Match 'no Allow ACE at all'
  }

  It 'FAILS CLOSED on a path that is not there - the opposite of Test-SandboxPoolReadCovered, deliberately' {
    # That one answers $false on an unreadable DACL because the safe direction
    # for a GRANT is to write it. The safe direction for a LAUNCH is to refuse.
    $verdict = Test-SandboxPathReachable -Path (Join-Path $script:TempRoot 'never-existed') -Sid $script:LeasedSid
    $verdict.Reachable | Should Be $false
    $verdict.Reason | Should Match 'does not exist'
  }

  It 'reads a REAL DACL off disk and finds a SID that is genuinely on it' {
    # The on-disk half, with no ACL write anywhere: the throwaway directory's
    # own inherited DACL is read, a SID it already allows is taken out of it,
    # and the function must agree. Inherited counts - the kernel does not care
    # where an Allow came from.
    $d = New-GateTempDir
    $present = Get-SidAlreadyOn $d
    ($null -ne $present) | Should Be $true

    (Test-SandboxPathReachable -Path $d -Sid $present).Reachable | Should Be $true
    (Test-SandboxPathReachable -Path $d -Sid $script:LeasedSid).Reachable | Should Be $false
  }

  It 'returns a RECORD and logs nothing, so a caller can act on it and a test can assert it' {
    $verdict = Test-SandboxPathReachable -Path 'C:\x' -Sid $script:LeasedSid -Principal 'S-1-x (egpt-sbx-05)' -Acl (New-FailingFolderAcl)
    $verdict.Path | Should Be 'C:\x'
    $verdict.Sid | Should Be $script:LeasedSid.Value
    $verdict.Principal | Should Be 'S-1-x (egpt-sbx-05)'
    ($verdict.Reachable -is [bool]) | Should Be $true
    [string]::IsNullOrWhiteSpace($verdict.Reason) | Should Be $false
  }
}

Describe 'the launcher wiring (the statements the launcher really runs)' {
  AfterEach { $script:IcaclsSpy.Clear() }

  It 'step (d) READS THE GRANT BACK: the gate is there, and it is after the grant' {
    # On the code that produced the 2026-09-23 failure there was no such line
    # at all, and Get-LauncherStatement throws rather than matching nothing.
    Get-LauncherStatement $script:GateDPattern | Should Not BeNullOrEmpty
    (Get-LauncherLineIndex $script:GateDPattern) | Should BeGreaterThan (Get-LauncherLineIndex $script:GrantPattern)
  }

  It "the extracted step (d) gate REFUSES on a folder the leased SID is not on - the launch is never reached" {
    # The shipped line, run verbatim, against a throwaway directory and a
    # synthetic SID: this is the whole live failure with nothing faked but the
    # names. Before the fix this statement does not exist.
    $stmt = Get-LauncherStatement $script:GateDPattern
    $TargetFolder = New-GateTempDir
    $leasedSid = $script:LeasedSid
    $leasedName = $script:LeasedName

    { Invoke-Expression $stmt } | Should Throw
    $script:IcaclsSpy.Count | Should Be 0
  }

  It 'the extracted step (d) gate PASSES for a SID the folder really allows' {
    $stmt = Get-LauncherStatement $script:GateDPattern
    $TargetFolder = New-GateTempDir
    $leasedSid = Get-SidAlreadyOn $TargetFolder
    $leasedName = $script:LeasedName

    { Invoke-Expression $stmt } | Should Not Throw
  }

  It 'step (f) asks AGAIN, immediately before the one launch whose cwd is the conversation folder' {
    # Two reads, not one: every -SharePath ACE, the private desktop and a whole
    # CreateProcessWithLogonW round trip for the profile scrub happen in
    # between, and an ACE can be purged by SID in that window - the lease lock
    # keeps two turns off one ACCOUNT, not off one FOLDER.
    $gateD = Get-LauncherLineIndex $script:GateDPattern
    $gateF = Get-LauncherLineIndex $script:GateFPattern
    $launch = Get-LauncherLineIndex $script:LaunchPattern

    $gateF | Should BeGreaterThan $gateD
    $launch | Should BeGreaterThan $gateF
  }

  It 'the extracted step (f) gate refuses the same way - an ACE that went away between (d) and (f) stops the turn' {
    $stmt = Get-LauncherStatement $script:GateFPattern
    $TargetFolder = New-GateTempDir
    $leasedSid = $script:LeasedSid
    $leasedName = $script:LeasedName

    { Invoke-Expression $stmt } | Should Throw
  }

  It 'BOTH gates ask about the durable Room, which is where every ACE actually lives' {
    # Since 2026-09-23 the launch cwd is the `egpt` MOUNT, not the Room - but an
    # ACE on a junction would be an ACE on nothing, so the grant, the ledger, the
    # revoke and both gates still name $TargetFolder. A gate that followed the
    # cwd would be verifying a name instead of the fact behind it.
    (Get-LauncherStatement $script:GateDPattern) | Should Match '-Path \$TargetFolder'
    (Get-LauncherStatement $script:GateFPattern) | Should Match '-Path \$TargetFolder'
    (Get-LauncherStatement $script:GrantPattern) | Should Match '-Path \$TargetFolder'
  }

  It 'the scrub pass is NOT gated, because its cwd is %SystemRoot% and every account can enter that' {
    (Get-LauncherStatement '-WorkingDirectory \$env:SystemRoot') | Should Match "-Label 'profile scrub'"
  }

  It 'NOTHING IS WIDENED: the launcher still grants only TargetFolder and the declared share paths' {
    # The rule the fix must not break. If the gate had been "made to pass" by
    # granting a parent directory or Everyone, it would show up here.
    $src = Get-Content -LiteralPath $script:LauncherScript -Raw
    (@([regex]::Matches($src, '(?m)^\s*Grant-SandboxPoolAce ')).Count) | Should Be 2
    ($src -match "(?m)^\s*Grant-SandboxPoolAce .*'Everyone'") | Should Be $false
    # The one exception, above the leaves: traverse-only, for the pool group.
    (@([regex]::Matches($src, 'Grant-SandboxTraverseChain ')).Count) | Should Be 1
    $lib = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'sandbox-account.ps1') -Raw
    $chainFn = $lib.Substring($lib.IndexOf('function Grant-SandboxTraverseChain'))
    $chainFn = ($chainFn -split '(?m)^\}')[0]
    (@([regex]::Matches($chainFn, 'Grant-SandboxPoolAce .*-Grant ''Traverse''')).Count) | Should Be 1
    ($chainFn -match "-Grant '(Read|Modify)'") | Should Be $false
  }

  It 'step (d3) takes every leaf this turn grants, after the leaf grants and before the launch' {
    $stmt = Get-LauncherStatement 'Grant-SandboxTraverseChain -Paths'
    foreach ($leaf in @('TargetFolder', 'SharePathList', 'SharePathReadOnlyList', 'PinSharePathList', 'PinSharePathReadOnlyList')) {
      $stmt | Should Match "@\(\`$$leaf\)"
    }
    (Get-LauncherLineIndex 'Grant-SandboxTraverseChain -Paths') | Should BeGreaterThan (Get-LauncherLineIndex 'Grant-SandboxPoolAce -Path \$sp ')
    (Get-LauncherLineIndex 'Grant-SandboxTraverseChain -Paths') | Should BeLessThan (Get-LauncherLineIndex $script:LaunchPattern)
  }
}

# ---------------------------------------------------------------------------
# THE POOL-WIDE RECLAIM ON THE LEASE PATH (2026-09-23) - the shipped statement,
# extracted and RUN, in the same style as the two gates above.
#
# WHY IT IS HERE AT ALL. The revoke mechanism was never broken; it was never
# reached. warm-cli-session.mjs ends a session with proc.kill() = TerminateProcess,
# so the launcher's `finally` does not run at the ORDINARY end of a sandboxed
# session, and the per-account reclaim at step (a2) only fires when THAT account
# is leased again. Measured on kg 2026-09-23 from the live artefacts: 14 of the
# 16 pool locks existed, NOT ONE was held, and all 14 ACEs their ledgers named
# were still on disk - nine conversations' thread stores, one of them granted to
# three pool accounts at once, the oldest lock two days old.
#
# NOTHING HERE TOUCHES THE OS, the same hard constraint as the rest of this file:
# the ledger names directories that carry NO ACE for anyone, so the revoke
# reconciles them to 'clean' and does not run icacls at all - which the spy (which
# NEVER forwards) then proves by staying empty. The locks live under $env:TEMP.
Describe 'the lease-path pool reclaim (the statement the launcher really runs)' {
  $locks = $null
  BeforeEach {
    $script:IcaclsSpy.Clear()
    $locks = New-GateTempDir
  }

  It 'is wired AFTER the lease and BEFORE the grant - litter must never cost this turn its account' {
    # While the sweep holds another account's stale lock, a launcher racing for
    # that account sees a live lease and walks on. Sweeping before our own lease
    # is taken could therefore cost THIS turn its preferred account.
    $sweep = Get-LauncherLineIndex 'Clear-SandboxAbandonedLeases -LocksDir \$locksDir'
    $sweep | Should BeGreaterThan (Get-LauncherLineIndex "leased pool account '\`$leasedName'  - fell back")
    $sweep | Should BeLessThan (Get-LauncherLineIndex $script:GrantPattern)
  }

  It 'the extracted statement really reclaims an abandoned lease, and writes no ACL to do it' {
    $stmt = Get-LauncherStatement 'Clear-SandboxAbandonedLeases -LocksDir \$locksDir'
    $locksDir = $locks
    $sweepBudget = 10
    $dead = New-GateTempDir
    # The lock is named after THIS user, and the prefix guard is pointed at that
    # name - the same substitution sandbox-account.Tests.ps1 makes, so the sweep
    # is aimed at a principal that resolves and is nobody's pool account.
    $savedPrefix = $SandboxPoolPrefix
    $script:SandboxPoolPrefix = $env:USERNAME
    try {
      $lock = Join-Path $locksDir "$($env:USERNAME).lock"
      $s = [System.IO.File]::Open($lock, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::ReadWrite)
      try { Write-SandboxLeaseLedger -Stream $s -Paths @($dead) } finally { $s.Close() }

      $sweptRecs = $null
      Invoke-Expression $stmt | Out-Null

      @($sweptRecs).Count | Should Be 1
      $sweptRecs[0].Status | Should Be 'reclaimed'
      (Test-Path -LiteralPath $lock) | Should Be $false
      # THE ACL PROOF: the ledger path carries no ACE for that account, so the
      # revoke reconciles it to 'clean' and never reaches icacls.
      $script:IcaclsSpy.Count | Should Be 0
    } finally { $script:SandboxPoolPrefix = $savedPrefix }
  }

  It 'A LIVE LEASE IS LEFT ALONE by the shipped statement - our own lock included' {
    # The launcher holds its own lock FileShare::None, which is exactly why it
    # needs no exemption: the sweep cannot open it and reports it 'held'. Here
    # that same fact stands in for a concurrent turn's lease.
    $stmt = Get-LauncherStatement 'Clear-SandboxAbandonedLeases -LocksDir \$locksDir'
    $locksDir = $locks
    $sweepBudget = 10
    $savedPrefix = $SandboxPoolPrefix
    $script:SandboxPoolPrefix = $env:USERNAME
    try {
      $lock = Join-Path $locksDir "$($env:USERNAME).lock"
      $s = [System.IO.File]::Open($lock, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::ReadWrite)
      try {
        Write-SandboxLeaseLedger -Stream $s -Paths @((New-GateTempDir))
        $sweptRecs = $null
        Invoke-Expression $stmt | Out-Null
        $sweptRecs[0].Status | Should Be 'held'
        (Test-Path -LiteralPath $lock) | Should Be $true
        $script:IcaclsSpy.Count | Should Be 0
      } finally { $s.Close() }
    } finally { $script:SandboxPoolPrefix = $savedPrefix }
  }

  It 'a sweep that THROWS does not take the turn down - we already hold the lease' {
    # Refusing a turn over someone else's litter would trade a leak for an
    # outage. The whole block is one try/catch that only logs.
    $src = Get-Content -LiteralPath $script:LauncherScript -Raw
    $block = $src.Substring($src.IndexOf('# ---- (a3)'), $src.IndexOf('$plainPwd = $null') - $src.IndexOf('# ---- (a3)'))
    ($block -match 'try \{') | Should Be $true
    ($block -match 'catch \{') | Should Be $true
    ($block -match 'throw') | Should Be $false
  }
}

# ---------------------------------------------------------------------------
# THE -SetEnv ENVIRONMENT BLOCK (2026-09-23). Second live failure, different
# from the 267 above and NOT a regression of it:
#   2026-09-23 12:35:44  turn ken/FakeRoomId0000000018: claude exited 1 mid-turn
#     + FullyQualifiedErrorId : sandbox-logon-launcher:
#       CreateEnvironmentBlock for 'egpt-sbx-08' failed, Win32 error 5
# A DIFFERENT pool account each time - egpt-sbx-12, then -05, then -08 - so not
# one broken account. 5 is ERROR_ACCESS_DENIED, raised inside userenv.
#
# THE CAUSE, measured on reve 2026-09-23, unelevated and read-only:
#   HKU\S-1-5-21-...-1013 (= reve\egpt-sbx-09, its hive loaded at that moment)
#     -> "Requested registry access is not allowed"
#   the operator's OWN hive, same call  -> opened, 6 values
#   this session's privileges: SeShutdown, SeChangeNotify, SeUndock,
#     SeIncreaseWorkingSet, SeTimeZone - no SeImpersonate, no SeBackup/SeRestore
#   IsInRole(Administrator) -> False  (unelevated: Administrators is deny-only)
# CreateEnvironmentBlock(hToken) has to read HKEY_USERS\<that SID> once the
# account's hive is LOADED. This caller may not, and may not impersonate or
# load its way in either. Hive not loaded -> userenv falls back to the DEFAULT
# profile and the call succeeds (which is the C:\Users\Default measurement the
# launcher already carried); hive loaded -> ACCESS_DENIED and the turn dies.
# The scrub pass is a LOGON_WITH_PROFILE logon as that same account moments
# earlier, and its unload is not instant - hence random, hence any account.
#
# THE FIX under test: the second logon is gone and the block is rendered with
# hToken = NULL, which reads no user hive at all. Every per-user name is
# supplied by the rebase that already existed.
#
# HOW THIS IS TESTED WITHOUT A LOGON. Two seams, both honest:
#  - the P/Invoke seam is FAKED by a [SandboxLogon] type defined here whose
#    CreateEnvironmentBlock encodes the measured rule: a NULL token succeeds, a
#    USER token is refused. The launcher's own statement is then EXTRACTED from
#    its source and run against it, so a copy pasted in here could not pass
#    while the shipped script still asked for a user token.
#  - the facts the fix RESTS on are measured against the REAL userenv in this
#    process: CreateEnvironmentBlock(NULL) needs no logon, no account and no
#    privilege, and writes nothing, so calling it touches nothing.
if (-not ([System.Management.Automation.PSTypeName]'SandboxLogon').Type) {
  Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
// A STAND-IN for the launcher's inline P/Invoke class, with the same three
// signatures the environment-block path uses. It never calls Windows.
public static class SandboxLogon {
  public static List<IntPtr> EnvBlockTokensSeen = new List<IntPtr>();
  public static int LogonUserCalls = 0;
  // THE MEASURED RULE, encoded: rendering a block from a USER token means
  // reading that user's hive, which the unelevated launcher may not do.
  public static bool CreateEnvironmentBlock(out IntPtr lpEnvironment, IntPtr hToken, bool bInherit) {
    EnvBlockTokensSeen.Add(hToken);
    if (hToken != IntPtr.Zero) { lpEnvironment = IntPtr.Zero; return false; }
    lpEnvironment = Marshal.StringToHGlobalUni("SystemRoot=C:\\WINDOWS\0USERPROFILE=C:\\Users\\Default\0\0");
    return true;
  }
  public static bool DestroyEnvironmentBlock(IntPtr p) { if (p != IntPtr.Zero) Marshal.FreeHGlobal(p); return true; }
  public static bool LogonUser(string u, string d, string p, int t, int pr, out IntPtr tok) {
    LogonUserCalls++; tok = new IntPtr(1234); return true;
  }
}
'@
}
# The REAL userenv, under its own name so the fake above can keep the
# launcher's. Used only for the two measurements the fix rests on.
if (-not ([System.Management.Automation.PSTypeName]'SandboxEnvProbe').Type) {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class SandboxEnvProbe {
  [DllImport("userenv.dll", SetLastError = true)]
  public static extern bool CreateEnvironmentBlock(out IntPtr lpEnvironment, IntPtr hToken, bool bInherit);
  [DllImport("userenv.dll", SetLastError = true)]
  public static extern bool DestroyEnvironmentBlock(IntPtr lpEnvironment);
}
'@
}
# Walk a Win32 environment block: NUL-terminated UTF-16 NAME=VALUE runs, one
# extra NUL closing the block. The same walk the launcher does.
function Read-EnvBlock([IntPtr]$Block) {
  $o = 0
  $out = New-Object System.Collections.Generic.List[string]
  while ($true) {
    $s = [Runtime.InteropServices.Marshal]::PtrToStringUni([IntPtr]::Add($Block, $o))
    if ([string]::IsNullOrEmpty($s)) { break }
    [void]$out.Add($s)
    $o += ($s.Length + 1) * 2
  }
  return $out
}
# The REAL system-variables block, read once. No token, no logon, no write.
function Get-RealSystemEnvBlock {
  $b = [IntPtr]::Zero
  if (-not [SandboxEnvProbe]::CreateEnvironmentBlock([ref]$b, [IntPtr]::Zero, $false)) { return $null }
  try { return @(Read-EnvBlock $b) } finally { [SandboxEnvProbe]::DestroyEnvironmentBlock($b) | Out-Null }
}
# A MULTI-LINE extraction, because these statements are not one line. Starts at
# the single line matching $Pattern and takes following lines until the
# accumulated text PARSES as a complete statement - so it is the shipped code
# and never a guess about where it ends.
function Get-LauncherStatementBlock([string]$Pattern) {
  $start = @(0..($script:LauncherLines.Count - 1) | Where-Object { $script:LauncherLines[$_] -match $Pattern })
  if ($start.Count -ne 1) { throw "expected exactly ONE launcher line matching /$Pattern/, found $($start.Count)" }
  $i = $start[0]
  for ($n = 1; $n -le 60; $n++) {
    if (($i + $n - 1) -ge $script:LauncherLines.Count) { break }
    $text = ($script:LauncherLines[$i..($i + $n - 1)]) -join "`r`n"
    $errs = $null
    [void][System.Management.Automation.Language.Parser]::ParseInput($text, [ref]$null, [ref]$errs)
    if (@($errs).Count -eq 0) { return $text }
  }
  throw "could not complete a statement starting at launcher line $($i + 1) for /$Pattern/"
}
$script:EnvBlockCallPattern = 'CreateEnvironmentBlock\(\[ref\]\$block'
$script:PerUserTablePattern = '\$perUser = \[ordered\]@\{'
# The names the launcher's rebase overwrites, taken by RUNNING its own table
# with a stand-in profile rather than by listing them here a second time.
function Get-LauncherRebaseKeys {
  $AccountName = 'egpt-sbx-08'
  $profilePath = 'C:\Users\egpt-sbx-08'
  $localAppData = Join-Path $profilePath 'AppData\Local'
  $userTemp = Join-Path $localAppData 'Temp'
  $homeDrive = [System.IO.Path]::GetPathRoot($profilePath).TrimEnd('\')
  # The mount, i.e. what Clear-SandboxProfileContents returns and what
  # Invoke-AsLeasedAccount passes through as -WorkingDirectory. Set here because
  # the shipped table closes over it for its PWD row.
  $WorkingDirectory = Join-Path $profilePath 'egpt'
  Invoke-Expression (Get-LauncherStatementBlock $script:PerUserTablePattern)
  return @($perUser.Keys)
}

Describe 'REPRODUCE: CreateEnvironmentBlock ACCESS_DENIED on the -SetEnv path' {
  BeforeEach {
    [SandboxLogon]::EnvBlockTokensSeen.Clear()
    [SandboxLogon]::LogonUserCalls = 0
  }

  It 'a USER token is refused by the faked seam - that refusal IS the live failure' {
    # The model the rest of this describe rests on, asserted directly so it
    # cannot quietly stop meaning anything.
    $p = [IntPtr]::Zero
    [SandboxLogon]::CreateEnvironmentBlock([ref]$p, (New-Object IntPtr 1234), $false) | Should Be $false
  }

  It 'the SHIPPED statement asks for the block with NO user token, and therefore succeeds' {
    # Pre-fix this same extraction hands the fake the token from LogonUser and
    # throws; post-fix it hands it IntPtr::Zero and returns.
    $stmt = Get-LauncherStatementBlock $script:EnvBlockCallPattern
    $block = [IntPtr]::Zero
    $AccountName = 'egpt-sbx-08'
    # A token in scope, non-zero, as if LogonUser had SUCCEEDED - which is
    # exactly what happened live: the logon worked and the RENDER was denied.
    # So a statement that still reaches for $token fails here, and one that
    # asks for IntPtr::Zero does not.
    $token = New-Object IntPtr 1234

    { Invoke-Expression $stmt } | Should Not Throw

    @([SandboxLogon]::EnvBlockTokensSeen).Count | Should Be 1
    [SandboxLogon]::EnvBlockTokensSeen[0] | Should Be ([IntPtr]::Zero)
  }

  It 'no second logon is performed for the environment block' {
    $stmt = Get-LauncherStatementBlock $script:EnvBlockCallPattern
    $block = [IntPtr]::Zero
    $AccountName = 'egpt-sbx-08'
    $token = New-Object IntPtr 1234
    Invoke-Expression $stmt

    [SandboxLogon]::LogonUserCalls | Should Be 0
  }

  It 'and there is no LogonUser left in the launcher to perform one' {
    # Prose may still explain why it went; a CALL or an IMPORT must not exist.
    $src = Get-Content -LiteralPath $script:LauncherScript -Raw
    ($src -match '\[SandboxLogon\]::LogonUser\(') | Should Be $false
    ($src -match 'extern bool LogonUser') | Should Be $false
    ($src -match 'LOGON32_LOGON_INTERACTIVE = ') | Should Be $false
  }

  It 'the block function is no longer handed the account password' {
    $src = Get-Content -LiteralPath $script:LauncherScript -Raw
    ($src -match 'New-SandboxEnvironmentBlock -AccountName \$AccountName -SetEnv \$SetEnv') | Should Be $true
    ($src -match 'New-SandboxEnvironmentBlock -AccountName \$AccountName -Password') | Should Be $false
    # ...and its own param block does not take one either.
    $fnStart = @(0..($script:LauncherLines.Count - 1) | Where-Object { $script:LauncherLines[$_] -match '^function New-SandboxEnvironmentBlock \{' })[0]
    $close = @(($fnStart + 1)..($script:LauncherLines.Count - 1) | Where-Object { $script:LauncherLines[$_] -match '^\s*\)\s*$' })[0]
    (($script:LauncherLines[$fnStart..$close] -join "`n") -match '\$Password') | Should Be $false
  }

  It 'THE TRAP still holds: bInherit is $false, so the operator environment is never folded in' {
    # The single most load-bearing argument in this feature, and untouched by
    # this change: $true here would fold the OPERATOR's environment into the
    # block and point a pool account at C:\Users\user. A lock, not a reproduce -
    # it held before and must go on holding.
    (Get-LauncherStatementBlock $script:EnvBlockCallPattern) | Should Match ',\s*\$false\)'
  }
}

Describe 'the system-variables block is enough (measured against the REAL userenv, nothing touched)' {
  It 'CreateEnvironmentBlock(NULL) succeeds for an unelevated caller with no logon at all' {
    # The fact the whole fix rests on, so it is measured rather than faked.
    $entries = Get-RealSystemEnvBlock
    ($null -ne $entries) | Should Be $true
    ($entries.Count -gt 0) | Should Be $true
  }

  It 'it carries the machine half a child actually needs' {
    $names = @(Get-RealSystemEnvBlock | ForEach-Object { $_.Substring(0, $_.IndexOf('=')) })
    foreach ($n in @('Path', 'SystemRoot', 'ComSpec', 'PATHEXT', 'ProgramFiles', 'windir')) {
      ($names -contains $n) | Should Be $true
    }
  }

  It 'EVERY name in it that carries a USER is one the rebase overwrites - nothing user-shaped survives' {
    # THE REAL RISK OF THIS FIX, locked: the NULL block is not user-free, it is
    # SYSTEM/Default-shaped (USERPROFILE=C:\Users\Default, USERNAME=SYSTEM,
    # TEMP=C:\WINDOWS\TEMP). If a node's block carried some other such name that
    # the rebase does not set, the child would run pointed at it. This fails
    # then, by name.
    $keys = @(Get-LauncherRebaseKeys)
    $leaky = @(Get-RealSystemEnvBlock | Where-Object {
        $v = $_.Substring($_.IndexOf('=') + 1)
        $v -match '(?i)\\Users\\Default' -or $v -eq 'SYSTEM' -or $v -match '(?i)^%?SystemRoot%?\\TEMP$' -or $v -match '(?i)^C:\\WINDOWS\\TEMP$'
      } | ForEach-Object { $_.Substring(0, $_.IndexOf('=')) })
    # There IS at least one on any normal node - if there were none, this test
    # would be passing vacuously and proving nothing.
    ($leaky.Count -gt 0) | Should Be $true
    foreach ($n in $leaky) { ($keys -contains $n) | Should Be $true }
  }
}

Describe 'the rebase is the sole authority for every per-user name (the launcher table, extracted and run)' {
  $table = $null

  BeforeEach {
    # The shipped table, run with a stand-in profile. The locals it closes over
    # are set exactly as the launcher sets them - the four profile-derived ones
    # three lines above it, plus the cwd the function is handed as a parameter.
    $AccountName = 'egpt-sbx-08'
    $profilePath = 'C:\Users\egpt-sbx-08'
    $localAppData = Join-Path $profilePath 'AppData\Local'
    $userTemp = Join-Path $localAppData 'Temp'
    $homeDrive = [System.IO.Path]::GetPathRoot($profilePath).TrimEnd('\')
    $WorkingDirectory = Join-Path $profilePath 'egpt'
    Invoke-Expression (Get-LauncherStatementBlock $script:PerUserTablePattern)
    $table = $perUser
  }

  It 'covers every per-user name the removed user token used to contribute' {
    # MEASURED 2026-09-23: a real user token's block carried exactly these
    # beyond the NULL block, besides that user's own HKCU\Environment values.
    foreach ($n in @('USERPROFILE', 'USERNAME', 'TEMP', 'TMP', 'APPDATA', 'LOCALAPPDATA',
        'HOMEDRIVE', 'HOMEPATH', 'USERDOMAIN', 'USERDOMAIN_ROAMINGPROFILE', 'LOGONSERVER')) {
      ($table.Contains($n)) | Should Be $true
    }
  }

  It 'points them at the LEASED ACCOUNT - never C:\Users\Default, never the operator' {
    $table['USERPROFILE'] | Should Be 'C:\Users\egpt-sbx-08'
    $table['USERNAME'] | Should Be 'egpt-sbx-08'
    $table['TEMP'] | Should Be 'C:\Users\egpt-sbx-08\AppData\Local\Temp'
    $table['APPDATA'] | Should Be 'C:\Users\egpt-sbx-08\AppData\Roaming'
    foreach ($v in $table.Values) { ([string]$v -match '(?i)\\Users\\Default') | Should Be $false }
    foreach ($v in $table.Values) { ([string]$v -match '(?i)\\Users\\user(\\|$)') | Should Be $false }
  }

  It 'derives the two logon-session names from this machine, as a LOCAL account requires' {
    $table['USERDOMAIN'] | Should Be ([System.Environment]::MachineName)
    $table['USERDOMAIN_ROAMINGPROFILE'] | Should Be ([System.Environment]::MachineName)
    $table['LOGONSERVER'] | Should Be ("\\" + [System.Environment]::MachineName)
  }

  It 'SESSIONNAME is the ONE name that is gone, and it is NOT invented' {
    # The whole difference the fix makes to the child's environment. It is not
    # derivable from here, so it is left out rather than guessed - and said out
    # loud in the source rather than discovered later.
    ($table.Contains('SESSIONNAME')) | Should Be $false
    $src = Get-Content -LiteralPath $script:LauncherScript -Raw
    ($src -match 'SESSIONNAME') | Should Be $true
  }

  It 'the -SetEnv overlay still runs AFTER the rebase, so an explicit caller outranks it' {
    $rebase = (Get-LauncherLineIndex 'foreach \(\$n in \$perUser\.Keys\)')
    $overlay = (Get-LauncherLineIndex 'foreach \(\$pair in \$SetEnv\)')
    $overlay | Should BeGreaterThan $rebase
  }
}

# ---------------------------------------------------------------------------
# PWD: THE BEING'S OWN ANSWER TO `pwd` (2026-09-23).
#
# THE DEFECT THESE LOCK. The `egpt` mount below already made the CWD neutral,
# and at the OS level it worked: bash does not resolve a junction cwd, so with
# PWD unset it reports the junction. But Claude Code RESOLVES ITS CWD AT STARTUP
# and hands its Bash tool the resolved path, so a being asked to run `pwd` in a
# WhatsApp group answered
#   /c/Users/user/.egpt/conversations/whatsapp/<slug>
# - the operator's username and, in the slug, the name of the person the
# conversation is with, to everyone else in the room. An INHERITED PWD overrides
# that resolution and is the only lever that does, so the launcher sets one.
#
# THE FORM WAS MEASURED, NOT PICKED. Spawned with cwd on a real junction:
#   PWD unset       bash prints the junction; claude.exe prints the TARGET
#   windows form    echoed verbatim -> C:\...\tmp/x/link, MIXED separators
#   msys form       echoed verbatim by bash AND by claude.exe's Bash tool
# so both consumers want the msys form and there is no trade-off to settle.
#
# NOTHING HERE TOUCHES THE OS either: the shipped table and the shipped guard are
# EXTRACTED from the launcher and run against a stand-in profile path. No pool
# account, no junction and no environment block is created.
Describe 'PWD names the mount, so `pwd` in a chat quotes a pool account and nothing else' {
  $table = $null
  $script:MountForTests = 'C:\Users\egpt-sbx-08\egpt'

  BeforeEach {
    $AccountName = 'egpt-sbx-08'
    $profilePath = 'C:\Users\egpt-sbx-08'
    $localAppData = Join-Path $profilePath 'AppData\Local'
    $userTemp = Join-Path $localAppData 'Temp'
    $homeDrive = [System.IO.Path]::GetPathRoot($profilePath).TrimEnd('\')
    $WorkingDirectory = $script:MountForTests
    Invoke-Expression (Get-LauncherStatementBlock $script:PerUserTablePattern)
    $table = $perUser
  }

  It 'the block carries a PWD row at all - that row IS the fix' {
    ($table.Contains('PWD')) | Should Be $true
  }

  It 'its value is the MOUNT, rendered msys-style - the one form both consumers echo verbatim' {
    $table['PWD'] | Should Be '/c/Users/egpt-sbx-08/egpt'
  }

  It 'it is NOT a Windows path - that form is echoed verbatim too, with MIXED separators' {
    # The failure mode this rules out is WORSE than doing nothing: bash renders
    # an inherited C:\a\b as C:\a/b. Measured 2026-09-23.
    ([string]$table['PWD'] -match '\\') | Should Be $false
    ([string]$table['PWD']).StartsWith('/') | Should Be $true
  }

  It 'it names neither the operator nor a conversation - the whole point of the mount' {
    ([string]$table['PWD'] -match '(?i)/Users/user(/|$)') | Should Be $false
    ([string]$table['PWD'] -match '(?i)conversations') | Should Be $false
    ([string]$table['PWD'] -match '(?i)\.egpt') | Should Be $false
  }

  It 'it FOLLOWS -WorkingDirectory rather than being recomputed from the profile' {
    # THE LOCK THAT MATTERS. A table that derived the mount itself -
    # Join-Path $profilePath 'egpt', which looks identical on the shipped path -
    # would ignore the parameter and still answer /c/Users/egpt-sbx-08/egpt here.
    # Two places computing one path is the bug this repo keeps re-finding.
    $AccountName = 'egpt-sbx-08'
    $profilePath = 'C:\Users\egpt-sbx-08'
    $localAppData = Join-Path $profilePath 'AppData\Local'
    $userTemp = Join-Path $localAppData 'Temp'
    $homeDrive = [System.IO.Path]::GetPathRoot($profilePath).TrimEnd('\')
    $WorkingDirectory = 'C:\Users\egpt-sbx-08\somewhere-else'
    Invoke-Expression (Get-LauncherStatementBlock $script:PerUserTablePattern)

    $perUser['PWD'] | Should Be '/c/Users/egpt-sbx-08/somewhere-else'
  }

  It 'and the mount is still derived in exactly ONE place in the launcher' {
    # PROSE MAY NAME EITHER - the comments above both sites do, deliberately -
    # so only NON-COMMENT lines are counted, the same distinction the LogonUser
    # and junction-statement locks in this file already draw.
    $code = @($script:LauncherLines | Where-Object { $_ -notmatch '^\s*#' })
    # The scrub's own return, which is the value -WorkingDirectory is then given.
    (@($code | Where-Object { $_ -match "Join-Path \`$profilePath 'egpt'" }).Count) | Should Be 1
    # One conversion, at the one row that needs it.
    (@($code | Where-Object { $_ -match 'ConvertTo-MsysPath' }).Count) | Should Be 1
  }

  It 'the block is handed the SAME variable CreateProcessWithLogonW is handed' {
    # Not "a path that agrees with it" - the same name, in the same call frame,
    # so nothing can come between the two.
    $src = Get-Content -LiteralPath $script:LauncherScript -Raw
    ($src -match 'New-SandboxEnvironmentBlock -AccountName \$AccountName -SetEnv \$SetEnv -WorkingDirectory \$WorkingDirectory') | Should Be $true
    ($src -match '\$envBlock, \$WorkingDirectory, \[ref\]\$si') | Should Be $true
    # ...and the function really takes it, rather than reading some global.
    $fnStart = @(0..($script:LauncherLines.Count - 1) | Where-Object { $script:LauncherLines[$_] -match '^function New-SandboxEnvironmentBlock \{' })[0]
    $close = @(($fnStart + 1)..($script:LauncherLines.Count - 1) | Where-Object { $script:LauncherLines[$_] -match '^\s*\)\s*$' })[0]
    (($script:LauncherLines[$fnStart..$close] -join "`n") -match '\$WorkingDirectory') | Should Be $true
  }

  It 'PWD is the ONLY row added - every name that was in the table still is, in order' {
    # The other half of the brief: the existing rows are unchanged. Membership
    # AND order, so a row cannot be quietly dropped or reshuffled either.
    (@(Get-LauncherRebaseKeys) -join ',') | Should Be 'USERPROFILE,APPDATA,LOCALAPPDATA,TEMP,TMP,HOMEDRIVE,HOMEPATH,USERNAME,USERDOMAIN,USERDOMAIN_ROAMINGPROFILE,LOGONSERVER,PWD'
  }

  # ---- the guard, extracted and run. It is a SEPARATE statement from the table
  # (the table renders whatever it is given, which is what the test above needs),
  # so it is exercised on its own.
  It 'a cwd inside the account profile is accepted' {
    $stmt = Get-LauncherStatementBlock $script:CwdInsideProfilePattern
    $AccountName = 'egpt-sbx-08'
    $profilePath = 'C:\Users\egpt-sbx-08'
    $WorkingDirectory = $script:MountForTests

    { Invoke-Expression $stmt } | Should Not Throw
  }

  It 'a cwd that is the ROOM is REFUSED - the disclosure cannot come back through PWD' {
    # The exact regression this feature exists to prevent, arriving through an
    # environment variable instead of through a cwd. bash accepts ANY true name
    # for the directory it is in - measured 2026-09-23, the junction target is
    # echoed as happily as the junction - so the Room must be refused here.
    $stmt = Get-LauncherStatementBlock $script:CwdInsideProfilePattern
    $AccountName = 'egpt-sbx-08'
    $profilePath = 'C:\Users\egpt-sbx-08'
    $WorkingDirectory = 'C:\Users\user\.egpt\conversations\whatsapp\a-person-name-1234'

    $threw = $null
    try { Invoke-Expression $stmt } catch { $threw = $_.Exception.Message }

    ($null -ne $threw) | Should Be $true
    $threw | Should Match 'refusing'
    $threw | Should Match 'PWD'
    $threw | Should Match ([regex]::Escape($AccountName))
  }

  It 'and a lookalike sibling of the profile does not sneak past the prefix test' {
    # C:\Users\egpt-sbx-08-evil starts with the profile path as a STRING. The
    # guard compares against the path plus its separator, so it does not.
    $stmt = Get-LauncherStatementBlock $script:CwdInsideProfilePattern
    $AccountName = 'egpt-sbx-08'
    $profilePath = 'C:\Users\egpt-sbx-08'
    $WorkingDirectory = 'C:\Users\egpt-sbx-08-evil\egpt'

    { Invoke-Expression $stmt } | Should Throw
  }
}

# The Windows->msys renderer the PWD row uses. It lives in sandbox-account.ps1
# (the dot-sourceable half) and MIRRORS src\conversations-state.mjs's
# toMsysPath, which cannot be called from PowerShell. These are the same
# examples tests\conversations-state.test.mjs asserts the original against, so
# the pair cannot drift apart without one of the two suites going red.
Describe 'ConvertTo-MsysPath (the renderer, and its parity with the JS original)' {
  It 'renders a Windows path msys-style and leaves posix alone' {
    ConvertTo-MsysPath 'C:\Users\user' | Should Be '/c/Users/user'
    ConvertTo-MsysPath 'D:/work/x' | Should Be '/d/work/x'
    ConvertTo-MsysPath '/already/posix' | Should Be '/already/posix'
  }

  It 'is idempotent, so a value that has been through it once is safe to pass again' {
    $once = ConvertTo-MsysPath 'C:\Users\egpt-sbx-08\egpt'
    ConvertTo-MsysPath $once | Should Be $once
  }

  It 'lowercases the drive letter only - the rest of the path keeps its case' {
    # The pool account name is the whole value of this path, so mangling it
    # would defeat the log line and the being would quote a name that is not its
    # own.
    ConvertTo-MsysPath 'C:\Users\egpt-sbx-08\egpt' | Should Be '/c/Users/egpt-sbx-08/egpt'
  }

  It 'leaves a UNC path and an empty string alone rather than inventing a drive' {
    ConvertTo-MsysPath '\\server\share\x' | Should Be '//server/share/x'
    ConvertTo-MsysPath '' | Should Be ''
  }
}

# ---------------------------------------------------------------------------
# THE `egpt` MOUNT AS THE BEING'S CWD (operator ruling 2026-09-23).
#
# WHAT IT IS FOR. A sandboxed being's cwd used to be the durable Room,
# C:\Users\user\.egpt\conversations\whatsapp\<slug>, and it quoted that path into
# group chats all day - verbose tool lines read
#   Bash(cd "C:/Users/user/.egpt/conversations/whatsapp/Reencuentro CR...")
# disclosing the OPERATOR's username and profile layout and, because a slug is
# usually a PERSON'S NAME, a third party's private conversation name, to
# everyone else in the room. The cwd is now C:\Users\egpt-sbx-NN\egpt, a
# junction onto that same Room: a disposable account number and nothing else.
#
# TWO NAMES THAT MUST NOT COLLAPSE, which is what these lock:
#   $TargetFolder - the Room. EVERY ACL names it: the grant, the ledger, the
#                   revoke, and both reachability gates. A junction is a name;
#                   the target's DACL is the fact the kernel reads.
#   $sandboxCwd   - the mount. The cwd, and nothing else.
# The mount itself - that it carries the Room's ROOT-LEVEL FILES, that it is
# re-pointed per lease, and that deleting it never recurses into the Room - is
# locked where the statement lives, in setup\sandbox-account.Tests.ps1.
Describe 'the working directory is the mount, never the Room (the launcher wiring)' {
  It 'the launch cwd is $sandboxCwd - the Room path is not what the being is given' {
    (Get-LauncherStatement $script:LaunchPattern) | Should Match '-WorkingDirectory \$sandboxCwd'
    $src = Get-Content -LiteralPath $script:LauncherScript -Raw
    # Exactly one -WorkingDirectory names the Room... none. The scrub uses
    # %SystemRoot%, the launch uses the mount.
    ($src -match '-WorkingDirectory \$TargetFolder') | Should Be $false
  }

  It 'the cwd comes from the SCRUB, because only the scrub can plant it' {
    # The scrub runs AS the leased account, the one principal allowed to write
    # inside that profile. Deriving the cwd anywhere else would be a second
    # source of truth for one path, and the two would drift.
    (Get-LauncherStatementBlock $script:ScrubCallPattern) | Should Match '-RoomTarget \$TargetFolder'
  }

  It 'PLANTED AFTER THE SCRUB AND BEFORE THE LAUNCH - the ordering the design requires' {
    $grant = Get-LauncherLineIndex $script:GrantPattern
    $scrub = Get-LauncherLineIndex $script:ScrubCallPattern
    $guard = Get-LauncherLineIndex $script:CwdGuardPattern
    $gateF = Get-LauncherLineIndex $script:GateFPattern
    $launch = Get-LauncherLineIndex $script:LaunchPattern

    $scrub | Should BeGreaterThan $grant
    $guard | Should BeGreaterThan $scrub
    $gateF | Should BeGreaterThan $guard
    $launch | Should BeGreaterThan $gateF
  }

  It 'a scrub that planted NOTHING refuses the turn - it never falls back to the Room path' {
    # The one downgrade that would defeat the whole feature: running in the
    # conversation folder anyway. $null in, refusal out.
    $stmt = Get-LauncherStatementBlock $script:CwdGuardPattern
    $sandboxCwd = $null
    $leasedName = 'egpt-sbx-08'
    $TargetFolder = 'C:\Users\user\.egpt\conversations\whatsapp\a-person-name-1234'

    $threw = $null
    try { Invoke-Expression $stmt } catch { $threw = $_.Exception.Message }

    ($null -ne $threw) | Should Be $true
    $threw | Should Match 'REFUSING'
    $threw | Should Match ([regex]::Escape($leasedName))
    # It says what is missing and how to fix it, and says why the obvious
    # fallback is not taken.
    $threw | Should Match 'egpt'
    $threw | Should Match 'profile'
  }

  It 'a scrub that DID plant one lets the turn through' {
    $stmt = Get-LauncherStatementBlock $script:CwdGuardPattern
    $sandboxCwd = 'C:\Users\egpt-sbx-08\egpt'
    $leasedName = 'egpt-sbx-08'
    $TargetFolder = 'C:\Users\user\.egpt\conversations\whatsapp\a-person-name-1234'

    { Invoke-Expression $stmt } | Should Not Throw
  }

  It 'THE SCRUB IS STILL THE ONLY PLANTER - the launcher grew no junction code of its own' {
    $src = Get-Content -LiteralPath $script:LauncherScript -Raw
    ($src -match '-ItemType Junction') | Should Be $false
    # Prose may name the generator; exactly one line may CALL it.
    (@([regex]::Matches($src, '\(Get-SandboxProfileJunctionStatement -RepoRoot')).Count) | Should Be 1
    # ...and the wide ~\src mount is not reachable from here any more: the
    # parameter was renamed with its meaning, so an old call site fails to bind
    # rather than silently mounting all of the operator's source (2026-09-23).
    ($src -match '-OperatorSrc') | Should Be $false
    (@([regex]::Matches($src, '(?m)^\s*\$sandboxCwd = ')).Count) | Should Be 1
  }

  # THE NODE'S READ MOUNTS (config.yaml global_read_paths, operator 2026-09-28:
  # "please frame this in config.yaml as global_read_paths list"). The spine
  # hands them as ONE -ReadMounts element, a JSON array of NAME=PATH strings, and
  # each is mounted only where its folder exists AND carries the provisioner's
  # standing grant - which it writes only after every .env under it is carved
  # out. The launcher's own statements are RUN here, so every "no link" half is
  # the shipped code's behaviour and not a reading of it.
  It '-ReadMounts goes through the ONE JSON parser: kg''s element parses, none is no entries, and a malformed entry THROWS' {
    Invoke-Expression (Get-LauncherStatementBlock '^function ConvertFrom-JsonArgv')
    $parse = Get-LauncherStatement '^\$ReadMountsList = ConvertFrom-JsonArgv'
    $shape = Get-LauncherStatementBlock '^foreach \(\$mount in \$ReadMountsList\)'
    # What sandbox-cli-session.mjs sends on kg.
    $ReadMounts = '["repos=C:/Users/user/src/siran"]'
    Invoke-Expression $parse; Invoke-Expression $shape
    ($ReadMountsList -join '|') | Should Be 'repos=C:/Users/user/src/siran'
    # The default: a node without the key sends no flag at all.
    $ReadMounts = ''
    Invoke-Expression $parse; Invoke-Expression $shape
    @($ReadMountsList).Count | Should Be 0
    # A bare path is not NAME=PATH: loud, before any lease is taken.
    $ReadMounts = '["C:/Users/user/src/siran"]'
    Invoke-Expression $parse
    { Invoke-Expression $shape } | Should Throw 'NAME=PATH'
  }

  # THE GRANT QUESTION IS ANSWERED BY A STUB, because this file writes no DACL
  # (see the header). The stub records what it was ASKED, so the wiring - each
  # path, the Read row, the pool group's SID - is what is proved here; the
  # predicate itself, against a real grant and a real inherited one, is proved in
  # sandbox-account.Tests.ps1 ('the launcher mounts a read path only over the
  # provisioner's grant').
  It 'plants each read mount only where its folder exists AND carries the provisioner''s grant, and says why not' {
    $groupSid = New-Object System.Security.Principal.SecurityIdentifier('S-1-5-21-1111111111-2222222222-3333333333-1100')
    function Get-SandboxPoolGroupSid { return $groupSid }
    $asked = New-Object System.Collections.Generic.List[string]
    $grantedOn = @()
    function Test-SandboxPoolAcePresent { param($Path, $Grant, $Sid) $asked.Add("$Path|$Grant|$($Sid.Value)"); return ($grantedOn -contains $Path) }
    $logged = New-Object System.Collections.Generic.List[string]
    function Log([string]$msg) { $logged.Add($msg) }
    $gate = { Invoke-Expression (Get-LauncherStatement '^\s*\$readMounts = \[ordered\]@\{\}'); Invoke-Expression (Get-LauncherStatementBlock '^\s*foreach \(\$entry in \$ReadMountsList\)'); $readMounts }
    $twoLink = Get-SandboxProfileJunctionStatement -RepoRoot 'C:\r' -RoomTarget 'C:\m'
    $fakeHome = New-GateTempDir
    $siran = (Join-Path $fakeHome 'src\siran') -replace '\\', '/'
    $gone = (Join-Path $fakeHome 'no-such') -replace '\\', '/'
    $ReadMountsList = @("repos=$siran", "gone=$gone")
    New-Item -ItemType Directory -Path $siran -Force | Out-Null
    # Folder present, NO grant (any node before its provisioner run): no link -
    # the statement is the two-link one, byte for byte - and one line each.
    $noGrant = . $gate
    $noGrant.Count | Should Be 0
    (Get-SandboxProfileJunctionStatement -RepoRoot 'C:\r' -RoomTarget 'C:\m' -ReadMounts $noGrant) | Should BeExactly $twoLink
    # ...and what it asked is exactly the provisioner's grant: this path, the
    # Read row, the pool GROUP's SID. The missing folder is not even asked about.
    ($asked -join ';') | Should Be "$siran|Read|$($groupSid.Value)"
    ($logged -join ';') | Should Match "read mount 'repos' not planted .*no explicit read grant on $([regex]::Escape($siran))"
    ($logged -join ';') | Should Match "read mount 'gone' not planted .*$([regex]::Escape($gone)) is not a folder on this node"
    # Granted: that one link joins the table; the missing one still does not.
    $grantedOn = @($siran)
    $withGrant = . $gate
    (@($withGrant.Keys) -join ',') | Should Be 'repos'
    (Get-SandboxProfileJunctionStatement -RepoRoot 'C:\r' -RoomTarget 'C:\m' -ReadMounts $withGrant) | Should Match ([regex]::Escape("@('repos','$siran')"))
    # ...and it is handed to the ONE generator, on the ONE call line.
    (Get-LauncherStatement '\(Get-SandboxProfileJunctionStatement -RepoRoot') | Should Match '-ReadMounts \$readMounts\)$'
  }

  # THE 1024-CHARACTER BUDGET (Invoke-AsLeasedAccount's BUDGET note). One mount
  # the size of kg's leaves 37 characters at an 80-character slug; a second can
  # cross it, and CreateProcessWithLogonW then fails the WHOLE scrub - no `egpt`,
  # the turn refused. So the launcher measures the command line it is about to
  # hand over and drops read mounts from the END until it fits, one line each.
  It 'drops the read mounts that would push the scrub past 1024 characters, last first and by name - never src or egpt' {
    Invoke-Expression (Get-LauncherStatementBlock '^function Format-Win32Arg')
    $logged = New-Object System.Collections.Generic.List[string]
    function Log([string]$msg) { $logged.Add($msg) }
    $build = Get-LauncherStatementBlock '^\s*do \{$'
    $profilePath = 'C:\Users\egpt-sbx-07'
    $AccountName = 'egpt-sbx-07'
    $psExe = 'C:\WINDOWS\System32\WindowsPowerShell\v1.0\powershell.exe'
    $repoRoot = 'C:\Users\user\src\egpt'
    $RoomTarget = 'C:\Users\user\.egpt\conversations\whatsapp\' + ('s' * 80)
    # kg's one mount: fits, nothing dropped.
    $readMounts = [ordered]@{ repos = 'C:/Users/user/src/siran' }
    Invoke-Expression $build
    (@($readMounts.Keys) -join ',') | Should Be 'repos'
    $logged.Count | Should Be 0
    $fits = ((@($psExe) + $scrubArgs | ForEach-Object { Format-Win32Arg $_ }) -join ' ').Length
    ($fits -le 1024) | Should Be $true
    # Three more of that size do not: the last ones go, each named, until it fits.
    $readMounts = [ordered]@{ repos = 'C:/Users/user/src/siran'; notes = 'C:/Users/user/Documents/notes'; music = 'C:/Users/user/Music/library'; books = 'C:/Users/user/Documents/books' }
    Invoke-Expression $build
    $kept = @($readMounts.Keys)
    $kept[0] | Should Be 'repos'
    ($kept.Count -lt 4) | Should Be $true
    $logged.Count | Should Be (4 - $kept.Count)
    ($logged -join ';') | Should Match "read mount 'books' not planted this lease .*over the 1024"
    ((@($psExe) + $scrubArgs | ForEach-Object { Format-Win32Arg $_ }) -join ' ').Length -le 1024 | Should Be $true
    # ...and the payload handed over is the one measured, with src and egpt in it.
    $scrubScript | Should Match ([regex]::Escape("@('src','$repoRoot'),@('egpt','$RoomTarget')"))
    $scrubArgs[-1] | Should BeExactly $scrubScript
  }
}

# The launch summary is the ONE launcher line sandbox-cli-session.mjs forwards to
# the daemon log on a successful turn. Its content is locked in
# sandbox-account.Tests.ps1 (Get-SandboxLaunchSummary); these lock that the
# launcher really emits it, once, about the cwd it then launches in.
Describe 'the launch summary line (the launcher wiring)' {
  It 'is logged AFTER the cwd guard and BEFORE the launch - once the mount is known, while the turn can still be seen' {
    $guard = Get-LauncherLineIndex $script:CwdGuardPattern
    $summary = Get-LauncherLineIndex $script:SummaryPattern
    $launch = Get-LauncherLineIndex $script:LaunchPattern
    $summary | Should BeGreaterThan $guard
    $launch | Should BeGreaterThan $summary
  }

  It 'the extracted statement names the LEASED account and the cwd the launch uses, read back off the disk' {
    $stmt = Get-LauncherStatement $script:SummaryPattern
    $logged = New-Object System.Collections.Generic.List[string]
    function Log([string]$msg) { $logged.Add($msg) }
    $leasedName = 'egpt-sbx-08'
    $sandboxCwd = Join-Path (New-GateTempDir) 'egpt'   # nothing planted there

    Invoke-Expression $stmt

    $logged.Count | Should Be 1
    $logged[0] | Should Be "launch account=egpt-sbx-08 cwd=$sandboxCwd junction=missing target=-"
  }
}

# Everything this suite made lives under one throwaway root, as in
# provision-service-account.Tests.ps1. Nothing outside it was created or
# modified, and no DACL anywhere was written.
Remove-Item -LiteralPath $script:TempRoot -Recurse -Force -ErrorAction SilentlyContinue

Describe 'the session namespace grant (the launcher wiring)' {
  # The ACE arithmetic is covered against the measured DACL in
  # setup\sandbox-account.Tests.ps1; this is only where and how the shipped
  # launcher calls it. Nothing here opens a real session directory.
  $script:NsCallPattern = 'Grant-SandboxSessionNamespace -SessionId'

  It 'runs on the launcher''s OWN session - the one CreateProcessWithLogonW puts the child in' {
    Get-LauncherStatement $script:NsCallPattern | Should Match '-SessionId \$launcherSession -PoolGroupSid \$poolGroupSid'
    Get-LauncherStatement '^\s*\$launcherSession = ' | Should Match 'GetCurrentProcess\(\)\.SessionId'
  }

  It 'is not fatal: the call sits alone in a try whose catch only warns' {
    $i = Get-LauncherLineIndex $script:NsCallPattern
    $script:LauncherLines[$i - 1].Trim() | Should Be 'try {'
    $script:LauncherLines[$i + 1].Trim() | Should Be '} catch {'
    $script:LauncherLines[$i + 2].Trim() | Should Match '^Log "WARNING: '
    $script:LauncherLines[$i + 3].Trim() | Should Be '}'
  }

  It 'runs after the desktop exists and before anything runs as the leased account' {
    $grant = Get-LauncherLineIndex $script:NsCallPattern
    ((Get-LauncherLineIndex '\$sandboxDesk = New-SandboxDesktop ') -lt $grant) | Should Be $true
    ($grant -lt (Get-LauncherLineIndex $script:ScrubCallPattern)) | Should Be $true
    ($grant -lt (Get-LauncherLineIndex $script:LaunchPattern)) | Should Be $true
  }

  It 'opens that session''s BNOLINKS link and reads the DACL back after writing it' {
    $start = Get-LauncherLineIndex '^function Grant-SandboxSessionNamespace \{'
    $end = $start + 1
    while ($end -lt $script:LauncherLines.Count -and $script:LauncherLines[$end] -notmatch '^\}') { $end++ }
    $body = $script:LauncherLines[$start..$end] -join "`n"
    $body | Should Match ([regex]::Escape('"\Sessions\BNOLINKS\$SessionId"'))
    $body | Should Match 'SD_EDIT_ACCESS'
    $write = $body.IndexOf('SetKernelObjectSecurity(')
    $readBack = $body.IndexOf('$readBack = Get-KernelObjectDacl')
    $verify = $body.IndexOf('Test-SandboxSessionNamespaceAce -SdBytes $readBack')
    ($write -gt 0 -and $readBack -gt $write -and $verify -gt $readBack) | Should Be $true
  }
}

# THE -SetEnv LIST IN EGPT_BOX_SETENV (2026-11-29). powershell.exe's command line
# is logged (Windows PowerShell event 400) where the pool accounts read it, so the
# win32 spine moved the list off it. The launcher's own block is EXTRACTED and run
# with the ONE parser; New-SandboxEnvironmentBlock is taken off the PARSED source
# (parsing runs nothing) and run against the faked [SandboxLogon] above, with a
# stand-in profile. Every value is fake.
function Get-LauncherFunction([string]$Name) {
  $ast = [System.Management.Automation.Language.Parser]::ParseFile($script:LauncherScript, [ref]$null, [ref]$null)
  $fn = @($ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $Name }, $false))
  if ($fn.Count -ne 1) { throw "expected exactly ONE launcher function $Name, found $($fn.Count)" }
  return $fn[0].Extent.Text
}
$script:BoxSetEnvPattern = '^if \(\$env:EGPT_BOX_SETENV\) \{'
$script:SetEnvParsePattern = '^\$SetEnvList\s+= ConvertFrom-JsonArgv'
$script:FakeSetEnv = '["CLAUDE_CODE_OAUTH_TOKEN=fake-oauth-0001","EGPT_BEING_TOKEN=fake-being-0002","EMPTY="]'

Describe 'the -SetEnv list arrives in EGPT_BOX_SETENV, off the logged command line' {
  BeforeEach {
    Remove-Item -LiteralPath Env:\EGPT_BOX_SETENV -ErrorAction SilentlyContinue
    Invoke-Expression (Get-LauncherStatementBlock '^function ConvertFrom-JsonArgv')
  }
  AfterEach { Remove-Item -LiteralPath Env:\EGPT_BOX_SETENV -ErrorAction SilentlyContinue }

  It 'EGPT_BOX_SETENV sets the entries, through the one JSON parser' {
    $env:EGPT_BOX_SETENV = $script:FakeSetEnv
    $SetEnv = ''
    Invoke-Expression (Get-LauncherStatementBlock $script:BoxSetEnvPattern)
    Invoke-Expression (Get-LauncherStatement $script:SetEnvParsePattern)
    ($SetEnvList -join '|') | Should Be 'CLAUDE_CODE_OAUTH_TOKEN=fake-oauth-0001|EGPT_BEING_TOKEN=fake-being-0002|EMPTY='
  }

  It 'the variable is gone before anything runs, and the inner block gets the entries, never the blob' {
    $env:EGPT_BOX_SETENV = $script:FakeSetEnv
    # bInherit is $false: even while it is set, the real system block does not carry it.
    @(Get-RealSystemEnvBlock | Where-Object { $_ -like 'EGPT_BOX_SETENV=*' }).Count | Should Be 0
    $SetEnv = ''
    Invoke-Expression (Get-LauncherStatementBlock $script:BoxSetEnvPattern)
    Invoke-Expression (Get-LauncherStatement $script:SetEnvParsePattern)
    [Environment]::GetEnvironmentVariable('EGPT_BOX_SETENV', 'Process') | Should Be $null
    ((Get-LauncherLineIndex $script:BoxSetEnvPattern) -lt (Get-LauncherLineIndex "^\. \(Join-Path \`$PSScriptRoot 'sandbox-account\.ps1'\)")) | Should Be $true

    Invoke-Expression (Get-LauncherFunction 'Set-EnvBlockEntry')
    Invoke-Expression (Get-LauncherFunction 'New-SandboxEnvironmentBlock')
    function Get-SandboxProfilePath { param($AccountName) return "C:\Users\$AccountName" }
    function Log([string]$msg) { }
    $info = New-SandboxEnvironmentBlock -AccountName 'egpt-sbx-08' -SetEnv $SetEnvList -WorkingDirectory 'C:\Users\egpt-sbx-08\egpt'
    try { $block = @(Read-EnvBlock $info.Ptr) } finally { [Runtime.InteropServices.Marshal]::FreeHGlobal($info.Ptr) }
    foreach ($e in @('CLAUDE_CODE_OAUTH_TOKEN=fake-oauth-0001', 'EGPT_BEING_TOKEN=fake-being-0002', 'EMPTY=')) { ($block -contains $e) | Should Be $true }
    @($block | Where-Object { $_ -like 'EGPT_BOX_SETENV=*' -or $_ -like '*fake-oauth-0001*fake-being-0002*' }).Count | Should Be 0
    ($info.Names -join ',') | Should Be 'CLAUDE_CODE_OAUTH_TOKEN,EGPT_BEING_TOKEN,EMPTY'
  }

  It '-SetEnv on the command line still works (a spine from before this)' {
    $SetEnv = '["CLAUDE_CODE_OAUTH_TOKEN=fake-oauth-0001"]'
    Invoke-Expression (Get-LauncherStatementBlock $script:BoxSetEnvPattern)
    Invoke-Expression (Get-LauncherStatement $script:SetEnvParsePattern)
    ($SetEnvList -join '|') | Should Be 'CLAUDE_CODE_OAUTH_TOKEN=fake-oauth-0001'
  }

  It 'both at once is REFUSED, not merged - and the variable is still dropped' {
    $env:EGPT_BOX_SETENV = '["A=1"]'
    $SetEnv = '["B=2"]'
    { Invoke-Expression (Get-LauncherStatementBlock $script:BoxSetEnvPattern) } | Should Throw 'refusing to merge'
    [Environment]::GetEnvironmentVariable('EGPT_BOX_SETENV', 'Process') | Should Be $null
  }
}
