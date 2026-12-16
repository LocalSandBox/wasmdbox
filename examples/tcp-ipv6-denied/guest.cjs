'use strict';

const assert = require('node:assert/strict');
const net = require('node:net');

const port = Number(process.argv[2]);
new Promise(resolve => {
  const socket = net.connect({ host: '::1', port, timeout: 1500 });
  socket.once('connect', () => { socket.destroy(); resolve('connected'); });
  socket.once('error', err => resolve(err.code || 'error'));
  socket.once('timeout', () => { socket.destroy(); resolve('timeout'); });
}).then(result => {
  assert.notEqual(result, 'connected');
  console.log('IPv6 loopback blocked:', result);
});
