param([string]$PrismaClient, [switch]$Property)
$ErrorActionPreference = 'Stop'
$previous = $env:WL_PUSH_PRISMA_CLIENT
try {
  if ($PrismaClient) { $env:WL_PUSH_PRISMA_CLIENT = (Resolve-Path -LiteralPath $PrismaClient).Path }
  $arguments = @((Join-Path $PSScriptRoot 'run-mysql-test.mjs'))
  if ($Property) { $arguments += '--property' }
  node @arguments
  if ($LASTEXITCODE -ne 0) { throw 'Disposable MySQL verification failed' }
} finally {
  $env:WL_PUSH_PRISMA_CLIENT = $previous
}
