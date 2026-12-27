// Learn more: https://github.com/testing-library/jest-dom
import '@testing-library/jest-dom'

// Database tests can run side by side when each Jest worker has a Postgres server of its own (CI does this): worker N uses the port DB_WORKER_PORT_BASE + N.
// Separate servers, not separate databases: a suite that watches for waiting locks would see another worker's on a shared one. Each test file also starts on a
// fresh copy of the migrated database, because which file ran before it on that worker changes from run to run
/* eslint-disable @typescript-eslint/no-require-imports -- a CommonJS setup file */
if (process.env.DB_WORKER_PORT_BASE) {
  const port = String(Number(process.env.DB_WORKER_PORT_BASE) + Number(process.env.JEST_WORKER_ID))
  const onThisServer = (address, database) => {
    const url = new URL(address)
    url.port = port
    if (database) url.pathname = `/${database}`
    return url.toString()
  }
  if (process.env.CREDIT_BOOKS_PG) process.env.CREDIT_BOOKS_PG = onThisServer(process.env.CREDIT_BOOKS_PG)
  if (process.env.DATABASE_URL) {
    // A new name every time, and nothing dropped: the file before this one may still hold connections to its own copy. The servers are thrown away after the run
    const migrated = new URL(process.env.DATABASE_URL).pathname.slice(1)
    const copy = `${migrated}_${require('node:crypto').randomUUID().replace(/-/g, '')}`
    require('node:child_process').execFileSync('psql', ['-q', '-v', 'ON_ERROR_STOP=1', '-d', onThisServer(process.env.DATABASE_URL, 'postgres'), '-c', `CREATE DATABASE "${copy}" TEMPLATE "${migrated}"`], { stdio: 'pipe' })
    process.env.DATABASE_URL = onThisServer(process.env.DATABASE_URL, copy)
  }
}

// Mock environment variables
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://test:test@localhost:5432/test'
process.env.ADMIN_API_TOKEN = process.env.ADMIN_API_TOKEN || 'test-admin-token'
process.env.OIDC_ISSUER = process.env.OIDC_ISSUER || 'http://oidc.workadventure.localhost'
process.env.OIDC_CLIENT_ID = process.env.OIDC_CLIENT_ID || 'test-client-id'
process.env.OIDC_CLIENT_SECRET = process.env.OIDC_CLIENT_SECRET || 'test-client-secret'


// A test never reaches Agent37: if the key of a real account is in the shell, it must not turn real computers on under a test
delete process.env.AGENT37_API_KEY
