@IF EXIST "%~dp0\node.exe" (
  "%~dp0\node.exe" --require "%~dp0\hook.js" "%~dp0\node_modules\tool\cli.js" %*
) ELSE (
  @SETLOCAL
  node --require "%~dp0\hook.js" "%~dp0\node_modules\tool\cli.js" %*
)
