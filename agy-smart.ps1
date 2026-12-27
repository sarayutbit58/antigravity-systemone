$root = Split-Path -Parent $MyInvocation.MyCommand.Path
& node (Join-Path $root "index.mjs") @args
exit $LASTEXITCODE
