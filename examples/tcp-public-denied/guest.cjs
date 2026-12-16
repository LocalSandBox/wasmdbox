'use strict';

const assert = require('node:assert/strict');
const net = require('node:net');

new Promise(resolve => {
  const socket = net.connect({ host: '93.184.216.34', port: 80, timeout: 1500 });
  socket.once('connect', () => { socket.destroy(); resolve('connected'); });
  socket.once('error', err => resolve(err.code || 'error'));
  socket.once('timeout', () => { socket.destroy(); resolve('timeout'); });
}).then(result => {
  assert.notEqual(result, 'connected');
  console.log('Public TCP blocked when network is disabled:', result);
});
