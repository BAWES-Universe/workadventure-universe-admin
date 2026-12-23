'use strict';

// Healthy only when a browser with its sandbox on can start.
const http = require('node:http');

const request = http.get({ socketPath: process.env.PAGE_OPENER_SOCKET || '/run/page-opener/opener.sock', path: '/health', timeout: 30_000 }, (response) => {
  response.resume();
  process.exit(response.statusCode === 200 ? 0 : 1);
});
request.on('error', () => process.exit(1));
request.on('timeout', () => process.exit(1));
