$ErrorActionPreference = "Stop"

$csvPath = Join-Path $PSScriptRoot "sample-contacts.csv"

if (-not (Test-Path $csvPath)) {
  throw "CSV not found: $csvPath"
}

$rows = Import-Csv $csvPath
$duplicates = $rows |
  Group-Object {
    $email = ""
    if ($null -ne $_.email) {
      $email = $_.email
    }
    $email.Trim().ToLower()
  } |
  Where-Object { $_.Name -and $_.Count -gt 1 }
$blankEmails = $rows | Where-Object {
  $email = ""
  if ($null -ne $_.email) {
    $email = $_.email
  }
  -not $email.Trim()
}

$result = [PSCustomObject]@{
  Path = $csvPath
  RowCount = $rows.Count
  BlankEmailCount = @($blankEmails).Count
  DuplicateEmailCount = @($duplicates).Count
  DuplicateEmails = @($duplicates | ForEach-Object { $_.Name })
}

$result | ConvertTo-Json -Depth 3

if ($blankEmails -or $duplicates) {
  exit 1
}
