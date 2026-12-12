'use strict';

// Windows CI never runs real DPAPI (PowerShell hangs on hosted runners). This reversible fake keeps
// the DPAPI store, its files and ACL checks in play; a real key is checked live on a Windows PC.
if (process.platform === 'win32') {
  const keystore = require('../../lib/hub/sync-keystore');
  keystore.protectWindows = text => 'fixture-dpapi:' + Buffer.from(text).toString('base64');
  keystore.unprotectWindows = text => Buffer.from(String(text).replace(/^fixture-dpapi:/, ''), 'base64').toString();
}
