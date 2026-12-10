const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const rootDir = path.resolve(__dirname, '..');
const testFiles = fs
  .readdirSync(rootDir)
  .filter((name) => /^test-.*\.js$/.test(name))
  .sort();

if (testFiles.length === 0) {
  console.error('No test-*.js files found in', rootDir);
  process.exit(1);
}

const failures = [];

for (const file of testFiles) {
  console.log(`\n=== Running ${file} ===`);
  const result = spawnSync(process.execPath, [path.join(rootDir, file)], {
    cwd: rootDir,
    stdio: 'inherit',
  });

  if (result.error) {
    console.error(`FAIL ${file}: ${result.error.message}`);
    failures.push(file);
  } else if (result.signal) {
    console.error(`FAIL ${file}: killed by signal ${result.signal}`);
    failures.push(file);
  } else if (result.status !== 0) {
    console.error(`FAIL ${file}: exited with code ${result.status}`);
    failures.push(file);
  } else {
    console.log(`PASS ${file}`);
  }
}

const passed = testFiles.length - failures.length;
console.log(`\nSummary: ${passed}/${testFiles.length} test scripts passed`);

if (failures.length > 0) {
  console.error('Failed test scripts:', failures.join(', '));
  process.exit(1);
}
