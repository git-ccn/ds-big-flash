/* 唤醒词判断 —— 名字必须**在开头**，才算在叫她。
 *
 * 这条规则是整个语音输入的安全阀：麦克风一直开着，热闹的时候什么声音都有。
 * 判松了，她会插进每一场对话里；判严了，老大叫一声没反应。
 * 所以这里钉住三件事：
 *   1. 前缀命中（句中不算）
 *   2. 名字后面那串标点要剥掉，不能把「，」当成话的内容
 *   3. 只喊了名字、没别的内容，要能认出来（主进程回一句「嗯？」而不是空跑一次对话）
 */
'use strict';

const { stripWake } = require('../wake');

let pass = 0;
let fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra == null ? '' : '  → ' + extra)); }
};

console.log('[唤醒词] 名字在开头才算');

{
  const r = stripWake('大肥鱼，帮我看下 main.js 报的错');
  ok('开头就叫名字：命中', r.hit === true);
  ok('名字后面的逗号被剥掉了，没混进话里', r.rest === '帮我看下 main.js 报的错', JSON.stringify(r.rest));
  ok('把命中的那个名字带回来了', r.wake === '大肥鱼');
}
{
  const r = stripWake('大肥鱼帮我查一下天气');
  ok('中间没标点也认', r.hit === true && r.rest === '帮我查一下天气', JSON.stringify(r));
}
{
  const r = stripWake('帮我查一下天气');
  ok('没叫名字：不命中', r.hit === false);
  ok('不命中时 rest 原样留着（主进程要拿它打日志）', r.rest === '帮我查一下天气');
}
{
  const r = stripWake('我刚才跟大肥鱼说了这件事');
  ok('名字在句中：不算叫她', r.hit === false, JSON.stringify(r));
}

console.log('[唤醒词] 识别结果里的花括号和空白');

{
  const r = stripWake('  “大肥鱼”：在吗');
  ok('前面有空白 + 引号 + 冒号：照样命中', r.hit === true, JSON.stringify(r));
  ok('引号冒号都剥干净了', r.rest === '在吗', JSON.stringify(r.rest));
}
{
  const r = stripWake('大肥鱼。');
  ok('只喊了一声：命中但没有内容', r.hit === true && r.rest === '', JSON.stringify(r));
}
{
  const r = stripWake('大肥鱼，');
  ok('名字 + 逗号：rest 是空串，不是逗号', r.rest === '', JSON.stringify(r.rest));
}
{
  const r = stripWake('大肥鱼，，， 帮我');
  ok('一串标点也只剥一层', r.hit === true && r.rest === '帮我', JSON.stringify(r));
}
{
  const r = stripWake('大肥魚 你说什么');
  ok('繁体「魚」也认（识别偶尔繁简混）', r.hit === true && r.rest === '你说什么', JSON.stringify(r));
}

console.log('[唤醒词] 坏输入不许炸');

{
  const r = stripWake('');
  ok('空串：不命中，不抛', r.hit === false && r.rest === '');
}
{
  const r = stripWake(null);
  ok('null：不命中，不抛', r.hit === false);
}
{
  const r = stripWake(undefined);
  ok('undefined：不命中，不抛', r.hit === false);
}
{
  const r = stripWake('   \n\t  ');
  ok('纯空白：不命中', r.hit === false && r.rest === '');
}
{
  const r = stripWake(12345);
  ok('数字：当字符串处理，不抛', r.hit === false);
}
{
  const r = stripWake({ a: 1 });
  ok('对象：不抛，不命中', r.hit === false, JSON.stringify(r));
}
{
  const r = stripWake('大肥鱼', ['大肥鱼']);
  ok('自定义名字表能吃', r.hit === true);
}
{
  const r = stripWake('小鲸鱼，过来', ['大肥鱼', '小鲸鱼']);
  ok('名字表有多条时挨个试', r.hit === true && r.wake === '小鲸鱼', JSON.stringify(r));
}
{
  const r = stripWake('大肥鱼', []);
  ok('名字表是空数组：退回默认那几条', r.hit === true);
}

console.log('\n============================');
console.log('唤醒词：通过 ' + pass + ' 项，失败 ' + fail + ' 项');
if (fail) process.exitCode = 1;
