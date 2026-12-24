# Testing and validation

## Run automated tests

```powershell
npm test
```

The default suite uses the in-memory store and covers the HTTP contract, authentication and admin bootstrap, prediction uniqueness/locking/scoring, HTTP and WebSocket replay ordering, chat moderation/rate limiting, grounded match answers, innings summaries, and a 50-client broadcast check.

The 50-client test starts the timer before issuing the simulation request and checks that all clients receive the same sequence within one second. Its reported elapsed time is a local in-process measurement, not a production or internet latency guarantee.

## PostgreSQL integration test

`npm run test:postgres` requires `TEST_DATABASE_URL` (the Neon pooled URL) and `TEST_DIRECT_URL` (the matching direct, unpooled URL). It skips if `TEST_DATABASE_URL` is missing and never falls back to `DATABASE_URL`. Run it only against a separate disposable Neon branch, never the main/development database.

The test creates a uniquely named admin, one prediction, one chat message, and one simulated delivery. Loading the app may also create the `demo` match row if it is absent. The test does not delete these records; discard the disposable Neon branch after verification or intentionally clean up its test data before reusing it.

Create a separate Neon branch first. In a dedicated PowerShell session, enter its pooled and direct URLs at the secure prompts below. The procedure reads production URLs from `.env` without printing them, normalizes away the pooler's `-pooler` hostname suffix, and stops unless both test URLs match each other and differ from both production targets. It does not modify `.env`.

```powershell
function Set-ProcessSecret([string]$Name) {
  $secret = Read-Host "Neon test branch $Name" -AsSecureString
  if ($secret.Length -eq 0) { throw "$Name is required." }
  $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
  try {
    [Environment]::SetEnvironmentVariable(
      $Name,
      [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer),
      "Process"
    )
  } finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
    $secret.Dispose()
  }
}

function Read-DotEnvValue([string]$Name) {
  $line = Get-Content -LiteralPath ".env" |
    Where-Object { $_ -match ('^\s*' + [regex]::Escape($Name) + '\s*=') } |
    Select-Object -First 1
  if (-not $line) { throw "Could not verify local $Name; stopping." }
  $value = $line.Substring($line.IndexOf('=') + 1).Trim()
  if ($value.Length -ge 2) {
    $first = $value.Substring(0, 1)
    $last = $value.Substring($value.Length - 1, 1)
    if (($first -eq '"' -and $last -eq '"') -or ($first -eq "'" -and $last -eq "'")) {
      $value = $value.Substring(1, $value.Length - 2)
    }
  }
  if ([string]::IsNullOrWhiteSpace($value)) { throw "Local $Name is empty; stopping." }
  return $value
}

function Get-NeonTarget([string]$ConnectionString) {
  try { $uri = [Uri]$ConnectionString }
  catch { throw "A Neon connection URL could not be parsed; stopping." }
  if (($uri.Scheme -ne "postgresql") -and ($uri.Scheme -ne "postgres")) {
    throw "A PostgreSQL URL could not be verified; stopping."
  }
  $hostName = $uri.DnsSafeHost.ToLowerInvariant()
  if ($hostName -notlike "*.neon.tech") { throw "A Neon endpoint could not be verified; stopping." }
  $hostName = $hostName -replace '-pooler(?=\.|$)', ''
  $database = [Uri]::UnescapeDataString($uri.AbsolutePath.Trim('/')).ToLowerInvariant()
  if ([string]::IsNullOrWhiteSpace($database)) { throw "A database name could not be verified; stopping." }
  return [pscustomobject]@{
    RawHost = $uri.DnsSafeHost.ToLowerInvariant()
    Target = "$hostName/$database"
  }
}

Set-ProcessSecret "TEST_DATABASE_URL"
Set-ProcessSecret "TEST_DIRECT_URL"
if ([string]::IsNullOrWhiteSpace($env:TEST_DATABASE_URL) -or
    [string]::IsNullOrWhiteSpace($env:TEST_DIRECT_URL)) {
  throw "Both test URLs are required; stopping."
}

$testPooled = Get-NeonTarget $env:TEST_DATABASE_URL
$testDirect = Get-NeonTarget $env:TEST_DIRECT_URL
$productionPooled = Get-NeonTarget (Read-DotEnvValue "DATABASE_URL")
$productionDirect = Get-NeonTarget (Read-DotEnvValue "DIRECT_URL")
if ($testPooled.RawHost -notmatch '-pooler(?=\.|$)') {
  throw "TEST_DATABASE_URL must use the Neon pooled endpoint; stopping."
}
if ($testDirect.RawHost -match '-pooler(?=\.|$)') {
  throw "TEST_DIRECT_URL must use the direct, unpooled endpoint; stopping."
}
if ($productionPooled.Target -ne $productionDirect.Target) {
  throw "The production URLs in .env do not identify the same target; stopping."
}
if ($testPooled.Target -ne $testDirect.Target) {
  throw "The test URLs do not identify the same Neon endpoint and database; stopping."
}
foreach ($testTarget in @($testPooled.Target, $testDirect.Target)) {
  foreach ($productionTarget in @($productionPooled.Target, $productionDirect.Target)) {
    if ($testTarget -eq $productionTarget) {
      throw "A test URL matches a production target; stopping."
    }
  }
}
Write-Output "Separate Neon test target verified; connection strings were not displayed."

[Environment]::SetEnvironmentVariable("DATABASE_URL", $env:TEST_DATABASE_URL, "Process")
[Environment]::SetEnvironmentVariable("DIRECT_URL", $env:TEST_DIRECT_URL, "Process")

npm run db:generate
if ($LASTEXITCODE -ne 0) { throw "Prisma client generation failed." }
npm run db:migrate
if ($LASTEXITCODE -ne 0) { throw "Test-branch migration failed." }

$postgresOutput = & npm run test:postgres 2>&1
$postgresExitCode = $LASTEXITCODE
$postgresText = $postgresOutput -join "`n"
$postgresOutput
if ($postgresExitCode -ne 0 -or
    $postgresText -notmatch '(?m)pass 1\s*$' -or
    $postgresText -notmatch '(?m)fail 0\s*$' -or
    $postgresText -notmatch '(?m)skipped 0\s*$') {
  throw "The PostgreSQL test did not pass exactly once without being skipped."
}

npm test
if ($LASTEXITCODE -ne 0) { throw "The complete test suite failed." }
```

Keep the Neon SSL parameters unchanged in both test URLs. Only after target verification does this procedure set `DATABASE_URL` and `DIRECT_URL` in the current PowerShell process; the production `.env` is read-only. `npm run db:migrate` uses the test branch's `DIRECT_URL`; the integration test sets its app connection from `TEST_DATABASE_URL`.

Confirm the `test:postgres` summary says `pass 1`, `fail 0`, and `skipped 0`; the command stops otherwise. Then `npm test` runs the full suite with the same test branch configured. The PostgreSQL test checks that login, leaderboard data, HTTP ball replay, WebSocket replay, and chat history survive an app restart.

## Schema and code checks

```powershell
$env:DATABASE_URL = "postgresql://user:password@localhost:5432/krikbuzz?schema=public"
npm exec prisma -- validate
node --check .\server.js
node --check .\database.js
node --check .\public\app.js
```

## Manual browser check

Run the app against a development/test database, open `/`, verify the live score and commentary update, and exercise signup, prediction, chat, Ask the Match, and innings summaries. Check a narrow viewport (for example 390 px), keyboard-only navigation, and screen-reader status announcements. A browser check should not be described as a production load or accessibility certification.

## Current validation record

The latest run in this workspace passed 13 tests with 1 PostgreSQL integration test skipped and no failures. The 50-client local delivery check was measured at 12.50 ms.

The browser UI was exercised at a 375 CSS-pixel mobile viewport and a 1425 CSS-pixel desktop viewport. Neither had horizontal overflow. Signup, Ask the Match, prediction submission, and chat submission worked in the browser. This was a browser smoke test, not a full accessibility audit.

The PostgreSQL restart test was skipped because `TEST_DATABASE_URL` was not configured, so database restart behavior was not verified in that run.

The latest `npm audit` reports four high-severity findings in the Prisma configuration dependency tree (`@prisma/config`, `deepmerge-ts`, `effect`, and `prisma`). The available automatic fix upgrades Prisma to 8.0.1, a breaking major upgrade; the current application has not been migrated to that major. Recheck advisories and validate an upstream compatible fix before production release.
