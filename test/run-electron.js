/* 临时工具：起 electron 跑主进程（清掉 ELECTRON_RUN_AS_NODE，
 * 否则 electron 会把自己当 node 跑，require('electron') 拿不到 app）。 */
'use strict';
const { spawn } = require('child_process');

const env = Object.assign({}, process.env);
delete env.ELECTRON_RUN_AS_NODE;

/* 第一个参数是 .js 文件时直接跑那个脚本（诊断用）；否则跑整个程序 */
const rest = process.argv.slice(2);
const args = rest[0] && /\.js$/i.test(rest[0]) ? rest : ['.'].concat(rest);
const p = spawn(require('electron'), args, { env, stdio: 'inherit' });
p.on('exit', (code) => process.exit(code === null ? 1 : code));
