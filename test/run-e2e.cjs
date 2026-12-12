const { spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { existsSync } = require('node:fs');
const { dirname, join } = require('node:path');
const { loadEnvFile } = require('node:process');
const { PrismaClient } = require('@prisma/client');

function run(script, args, env) {
  const child = spawnSync(process.execPath, [script, ...args], {
    env,
    stdio: 'inherit',
  });
  if (child.error) throw child.error;
  return child.status ?? 1;
}

async function main() {
  if (existsSync('.env')) loadEnvFile();
  const databaseUrl =
    process.env.CONFIRMATION_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error(
      'Set DATABASE_URL or CONFIRMATION_TEST_DATABASE_URL in .env.',
    );
  }

  const schema = 'e2e_' + randomUUID().replaceAll('-', '');
  const url = new URL(databaseUrl);
  url.searchParams.set('schema', schema);
  const env = {
    ...process.env,
    DATABASE_URL: url.toString(),
    CONFIRMATION_TEST_DATABASE_URL: url.toString(),
  };
  const prisma = new PrismaClient({ datasourceUrl: url.toString() });
  try {
    const migration = run(
      require.resolve('prisma/build/index.js'),
      ['migrate', 'deploy'],
      env,
    );
    if (migration !== 0) {
      process.exitCode = migration;
      return;
    }

    const jest = join(
      dirname(require.resolve('jest/package.json')),
      'bin',
      'jest.js',
    );
    const args = process.argv.slice(2);
    if (!args.includes('--runInBand')) args.unshift('--runInBand');
    process.exitCode = run(
      jest,
      ['--config', './test/jest-e2e.json', ...args],
      env,
    );
  } finally {
    try {
      // The schema identifier is generated here from a UUID.
      await prisma.$executeRawUnsafe(
        `DROP SCHEMA IF EXISTS "${schema}" CASCADE`,
      );
    } finally {
      await prisma.$disconnect();
    }
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
