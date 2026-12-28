const nextJest = require('next/jest')

const createJestConfig = nextJest({
  // Provide the path to your Next.js app to load next.config.js and .env files in your test environment
  dir: './',
})

// Add any custom config to be passed to Jest
const customJestConfig = {
  setupFilesAfterEnv: ['<rootDir>/jest.setup.js'],
  testEnvironment: 'node', // Use node for API tests, not jsdom
  // Jest 30 wraps what a test file left on the global scope in a warning when the file ends, the Prisma client too. Reading `constructor`
  // on the wrapped client then calls itself until the stack overflows, which ends the worker ("Jest worker encountered 4 child process
  // exceptions" on computer-db). Nothing is really deleted by that default, so turning it off keeps the memory use as it was
  testEnvironmentOptions: { globalsCleanup: 'off' },
  moduleNameMapper: {
    '^@/(.*)$': '<rootDir>/$1',
  },
  testMatch: [
    '**/__tests__/**/*.test.[jt]s?(x)',
    '**/?(*.)+(spec|test).[jt]s?(x)',
  ],
  testPathIgnorePatterns: [
    '/node_modules/',
    '/.next/',
  ],
  transformIgnorePatterns: [
    'node_modules/(?!(openid-client|oauth4webapi)/)',
  ],
  collectCoverageFrom: [
    'app/**/*.{js,jsx,ts,tsx}',
    'lib/**/*.{js,jsx,ts,tsx}',
    '!**/*.d.ts',
    '!**/node_modules/**',
    '!**/.next/**',
  ],
  testTimeout: 10000,
  // Jest 30 by default wraps what a test left on the global object, to warn when it is read after the file has ended. The database client is kept there, and reading a wrapped
  // one overflows the stack: work a test left running then takes the whole Jest worker down ("child process exceptions")
  testEnvironmentOptions: { globalsCleanup: 'off' },
}

// createJestConfig is exported this way to ensure that next/jest can load the Next.js config which is async. The database suites (ROLES_DB_TEST) share ONE
// database and its settings rows (the Instant limits, the meter, the bot limits): they run one at a time, whichever command starts jest, so one suite can never
// delete or reseed what another is reading. The exception is DB_WORKER_PORT_BASE (jest.setup.js): there every worker has its own server. The flag is read AFTER next/jest has loaded the .env files (a flag set in .env.test is not in the environment
// before that), so it is read inside the async config, never when this file is first evaluated
const withNextConfig = createJestConfig(customJestConfig)
module.exports = async () => {
  const config = await withNextConfig()
  return {
    ...config,
    ...(process.env.ROLES_DB_TEST && !process.env.DB_WORKER_PORT_BASE ? { maxWorkers: 1 } : {}),
    // Side by side on a small CI runner a database test that takes 4 s alone can pass 10 s
    ...(process.env.DB_WORKER_PORT_BASE ? { testTimeout: 30000 } : {}),
  }
}
