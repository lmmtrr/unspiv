const steps = [
  ['svelte', ['bun', 'run', 'check']],
  ['bun-test', ['bun', 'test', 'tests']],
  ['cargo-check', ['cargo', 'check', '--workspace', '--all-targets', '--manifest-path', '../Cargo.toml']],
  ['cargo-test', ['cargo', 'test', '--workspace', '--manifest-path', '../Cargo.toml']],
];
const only = process.argv.slice(2);
const results = [];
for (const [name, cmd] of steps) {
  if (only.length && !only.some((o) => name.startsWith(o))) continue;
  console.log(`\n=== ${name}: ${cmd.join(' ')}`);
  const started = performance.now();
  const proc = Bun.spawnSync(cmd, { stdout: 'inherit', stderr: 'inherit' });
  results.push([name, proc.exitCode, ((performance.now() - started) / 1000).toFixed(1)]);
}
console.log('\n=== summary');
for (const [name, code, secs] of results) console.log(`${code === 0 ? 'ok  ' : 'FAIL'} ${name} (${secs}s)`);
process.exit(results.every(([, code]) => code === 0) ? 0 : 1);
