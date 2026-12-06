// 在 NAS 容器里跑：验 0.11.3 9be9b7c 的「回归监测改用 broken 判据」在真机上确实成立。
// 只读挂载的 /app 就是看板容器正在跑的那一份代码（同一批文件，同一份 node_modules）。

// APP_ROOT：容器里是 /app；本地试跑时指到仓库根，验的仍是同一份 dist。
const APP = process.env.APP_ROOT ?? '/app';
const { verdictsOf, noReadingsOf } = await import(`${APP}/dist/rsi/verify/regress.js`);
const { passedValid, unmeasuredOf, validSamplesOf, brokenSamplesOf, isBrokenStopReason } =
  await import(`${APP}/dist/evals/run/broken.js`);
const { BROKEN_STOP_REASONS } = await import(`${APP}/dist/run/trace/stop-reason.js`);

const results = [];
const check = (name, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  results.push({ name, ok, actual, expected });
  console.log(
    `${ok ? 'PASS' : 'FAIL'}  ${name}  => ${JSON.stringify(actual)}${ok ? '' : ` (期望 ${JSON.stringify(expected)})`}`,
  );
};

// 采样形状构造器。字段只给判据真正读的那些（纯函数，不碰运行期）。
const mk = ({ name = 'a', passed, samples, passedSamples, brokenSamples, stopReason }) => {
  const c = {
    name,
    task: 't',
    split: 'train',
    passed,
    failures: [],
    tokens: 0,
    iterations: 0,
    durationMs: 1,
  };
  if (stopReason !== undefined) c.stopReason = stopReason;
  if (samples !== undefined) c.samples = samples;
  if (passedSamples !== undefined) c.passedSamples = passedSamples;
  if (brokenSamples !== undefined) c.brokenSamples = brokenSamples;
  return c;
};

console.log('--- 采样判据 ---');

// 1) 1 过 2 崩：门/监测都该认为「过」，因为有效读数 1/1 过了
const oneOfThree = mk({
  passed: false,
  samples: 3,
  passedSamples: 1,
  brokenSamples: 2,
  stopReason: 'timeout',
});
check('validSamplesOf(1过2崩) = 1', validSamplesOf(oneOfThree), 1);
check('brokenSamplesOf(1过2崩) = 2', brokenSamplesOf(oneOfThree), 2);
check('passedValid(1过2崩) = true', passedValid(oneOfThree), true);
check('unmeasuredOf(1过2崩) = false', unmeasuredOf(oneOfThree), false);

// 2) 关键修正 ①：它不能进 regressed
check(
  'verdictsOf([1过2崩]).regressed = []',
  verdictsOf(['a'], [oneOfThree]).regressed.map((r) => r.case),
  [],
);
check('verdictsOf([1过2崩]).actual = [a]', verdictsOf(['a'], [oneOfThree]).actual, ['a']);

// 3) 0/3 全跑成却没通过：这是真退步，不能被「也许崩过」放过
const zeroOfThree = mk({
  passed: false,
  samples: 3,
  passedSamples: 0,
  brokenSamples: 0,
  stopReason: 'end_turn',
});
check('passedValid(0过3崩0) = false', passedValid(zeroOfThree), false);
check(
  'verdictsOf([0/3 全跑成]).regressed = [a]',
  verdictsOf(['a'], [zeroOfThree]).regressed.map((r) => r.case),
  ['a'],
);

// 4) 关键修正 ②：每条都 2 过 1 崩，不能拼成「所有用例都没跑起来」
const flakyFive = Array.from({ length: 5 }, (_, i) =>
  mk({
    name: `c${i}`,
    passed: true,
    samples: 3,
    passedSamples: 2,
    brokenSamples: 1,
    stopReason: 'timeout',
  }),
);
check('noReadingsOf(5 条各 2过1崩) = false', noReadingsOf(flakyFive), false);
check(
  '每条 unmeasuredOf 均为 false',
  flakyFive.map((c) => unmeasuredOf(c)),
  [false, false, false, false, false],
);

// 5) 真的全都没跑成：仍要判「没有读数」（有效采样为 0）
const allBrokenMulti = [
  mk({
    name: 'x',
    passed: false,
    samples: 3,
    passedSamples: 0,
    brokenSamples: 3,
    stopReason: 'timeout',
  }),
  mk({
    name: 'y',
    passed: false,
    samples: 3,
    passedSamples: 0,
    brokenSamples: 3,
    stopReason: 'error',
  }),
];
check('noReadingsOf(全崩多采样) = true', noReadingsOf(allBrokenMulti), true);

// 6) 单次采样 + 端点故障：保持老行为（全 error 仍是「没跑起来」）
const singleError = [
  mk({ name: 'x', passed: false, stopReason: 'error' }),
  mk({ name: 'y', passed: false, stopReason: 'threw' }),
];
check('noReadingsOf(单次全 error) = true（行为未变）', noReadingsOf(singleError), true);
check(
  '单次 error 的 unmeasuredOf = false（不去改宽历史口径）',
  unmeasuredOf(singleError[0]),
  false,
);

// 7) 老报告兼容：没有 samples / brokenSamples 时按报告里的布尔
const legacyPass = mk({ passed: true, stopReason: 'end_turn' });
const legacyFail = mk({ passed: false, stopReason: 'end_turn' });
check('passedValid(老报告 passed=true) = true', passedValid(legacyPass), true);
check('passedValid(老报告 passed=false) = false', passedValid(legacyFail), false);
check('validSamplesOf(老报告) = undefined', validSamplesOf(legacyPass), undefined);

console.log('--- 停止原因清单（唯一一份）---');
check('BROKEN_STOP_REASONS = [error,threw,timeout]', [...BROKEN_STOP_REASONS].sort(), [
  'error',
  'threw',
  'timeout',
]);
check('isBrokenStopReason(timeout) = true', isBrokenStopReason('timeout'), true);
check(
  'isBrokenStopReason(aborted) = false（跑成了的一次运行）',
  isBrokenStopReason('aborted'),
  false,
);
check('isBrokenStopReason(undefined) = false', isBrokenStopReason(undefined), false);

console.log('--- CLI 入口 ---');
const { spawnSync } = await import('node:child_process');
const runCli = (args) => {
  const r = spawnSync(process.execPath, [`${APP}/dist/cli.js`, ...args], {
    cwd: APP,
    encoding: 'utf8',
    timeout: 60_000,
  });
  return { code: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
};
const { readFileSync } = await import('node:fs');
const pkgVersion = JSON.parse(readFileSync(`${APP}/package.json`, 'utf8')).version;
check('实装 package.json version = 0.11.3', pkgVersion, '0.11.3');
const build = readFileSync(`${APP}/dist/BUILD`, 'utf8').trim();
check('dist/BUILD 第二段 = 9be9b7c', build.split(' ')[1], '9be9b7c');

const help = runCli(['rsi', 'regress', '--help']);
check('rsi regress --help 退出码 0', help.code, 0);
check('rsi regress 支持 --repeat', /--repeat/.test(help.out), true);

const failed = results.filter((r) => !r.ok);
console.log(`\nSUMMARY ${results.length - failed.length}/${results.length} passed`);
if (failed.length > 0) {
  console.log(`FAILED: ${failed.map((r) => r.name).join(' | ')}`);
  process.exitCode = 1;
}
