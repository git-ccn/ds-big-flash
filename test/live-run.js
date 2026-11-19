/* 起 electron 跑任意主进程脚本：node test/live-run.js test/live-mood.js
 * （清掉 ELECTRON_RUN_AS_NODE，否则 electron 把自己当 node，require('electron') 拿不到 app） */
'use strict';
const { spawn } = require('child_process');
const path = require('path');

const env = Object.assign({}, process.env);
delete env.ELECTRON_RUN_AS_NODE;

const script = process.argv[2];
if (!script) {
  console.error('用法：node test/live-run.js <主进程脚本>');
  process.exit(1);
}

const p = spawn(require('electron'), [path.resolve(script)], { env, stdio: 'inherit' });
p.on('exit', (code) => process.exit(code === null ? 1 : code));
