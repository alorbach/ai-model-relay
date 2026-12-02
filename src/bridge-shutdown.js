'use strict';

const crypto = require('crypto');
const { killProcessTree } = require('./cuda-torch-venv');

// Keep the Bridge root process alive until the desktop kills its entire tree.
// An early process.exit() would orphan active provider/GPU child processes and
// make the existing tree terminator unable to find them.
function attachBridgeShutdown(channel, serverPromise) {
  const readyServer = Promise.resolve(serverPromise);
  readyServer.catch(() => {});
  let preparing;
  const listener = message => {
    if (!message || message.type !== 'prepare-shutdown' || typeof message.requestId !== 'string') return;
    if (!preparing) preparing = readyServer.then(server => server.prepareShutdown());
    preparing.then(() => {
      if (channel.connected) channel.send({ type: 'shutdown-ready', requestId: message.requestId }, () => {});
    }).catch(() => {
      // No ready acknowledgement means no claim that the persistent lock was
      // released. The parent's deadline remains responsible for tree teardown.
    });
  };
  channel.on('message', listener);
  return () => channel.off('message', listener);
}

function stopBridgeChild(child, { graceMs = 30000, forceExitWaitMs = 10000, killTree = killProcessTree, platform = process.platform } = {}) {
  const windows = platform === 'win32';
  const unconfirmed = () => new Error('Bridge process-tree shutdown could not be confirmed');
  if (!child) return Promise.resolve({ prepared: false });
  if (child.exitCode != null || child.signalCode) {
    return windows ? Promise.reject(unconfirmed()) : Promise.resolve({ prepared: false });
  }
  return new Promise((resolve, reject) => {
    const requestId = crypto.randomUUID();
    let forced = false;
    let prepared = false;
    let finished = false;
    let forceTimer;
    let graceTimer;
    const finish = error => {
      if (finished) return;
      finished = true;
      clearTimeout(graceTimer);
      clearTimeout(forceTimer);
      child.off('message', onMessage);
      child.off('exit', onExit);
      if (error) reject(error);
      else resolve({ prepared });
    };
    const onExit = () => {
      if (!windows) finish();
      else if (!forced) finish(unconfirmed());
    };
    const force = async () => {
      if (finished || forced) return;
      forced = true;
      clearTimeout(graceTimer);
      forceTimer = setTimeout(() => finish(unconfirmed()), forceExitWaitMs);
      try {
        const confirmed = await killTree(child, { timeoutMs: forceExitWaitMs, platform });
        if (windows) finish(confirmed === true ? undefined : unconfirmed());
      } catch {
        if (windows) finish(unconfirmed());
      }
    };
    const onMessage = message => {
      if (!forced && message && message.type === 'shutdown-ready' && message.requestId === requestId) {
        prepared = true;
        force();
      }
    };
    child.on('message', onMessage);
    child.once('exit', onExit);
    graceTimer = setTimeout(force, graceMs);
    if (!child.connected || typeof child.send !== 'function') { force(); return; }
    try { child.send({ type: 'prepare-shutdown', requestId }, error => { if (error) force(); }); }
    catch { force(); }
  });
}

module.exports = { attachBridgeShutdown, stopBridgeChild };
