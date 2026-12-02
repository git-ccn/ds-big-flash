/* ask_user 的单测：纯逻辑 + 工具 handler + loop 接线。
 *
 * 参考 D:\company\ai-agent 的 ask_user：它是**工具**，模型主动调用，
 * 这一轮停在半路等用户回话，回答作为 tool 结果回到模型手里，循环继续。
 * 本项目把它接到脚边输入条上（文本选择，不另做选择卡）。
 *
 * 盯的是三件容易悄悄坏掉的事：
 *   · "1 / B / 第一个 / 保留旧代码 / 随便 / 9" 这些回答到底被解析成什么；
 *   · handler 在没人可问（单测 / 子流程）时必须拒绝，不能假装问过；
 *   · loop 把 askUser 传进了 ctx，工具结果真的回给了模型。
 *
 * 跑法：node test/ask-user.test.js
 */
'use strict';
const askAnswer = require('../agent/ask-answer.js');
const tools = require('../agent/tools.js');
const loop = require('../agent/loop.js');

let bad = 0;
let total = 0;
function ok(name, cond, extra) {
  total++;
  if (!cond) bad++;
  console.log((cond ? 'pass ' : 'FAIL ') + name + (!cond && extra ? '  -> ' + extra : ''));
}

const OPTS = [
  { id: 'o1', label: '保留旧代码', description: '改动小' },
  { id: 'o2', label: '整份重写', description: '更干净，但风险大' },
  { id: 'o3', label: '先问你', description: '这次先不动' },
];

(async () => {
  /* ------------------------------------------------------ 1. 选项校验 */
  {
    console.log('-- normalizeOptions');
    const good = askAnswer.normalizeOptions([
      { label: 'A方案' },
      { label: 'B方案', description: '代价是慢一点' },
    ]);
    ok('两个选项合法', !!good.options && good.options.length === 2, JSON.stringify(good));
    ok('id 由服务端生成', good.options && good.options[0].id === 'o1', JSON.stringify(good.options));
    ok('description 可选', good.options && good.options[0].description === '');
    ok('一个选项 → 拒绝（不是选择题）', !!askAnswer.normalizeOptions([{ label: 'A' }]).error);
    ok('七个选项 → 拒绝（气泡要滚动）', !!askAnswer.normalizeOptions(
      Array.from({ length: 7 }, (_, i) => ({ label: 'x' + i }))).error);
    ok('不是数组 → 拒绝', !!askAnswer.normalizeOptions('A,B').error);
    ok('label 为空 → 拒绝', !!askAnswer.normalizeOptions([{ label: ' ' }, { label: 'B' }]).error);
  }

  /* ------------------------------------------------------ 2. 回答解析 */
  {
    console.log('-- parseAnswer');
    const one = askAnswer.parseAnswer('1', OPTS, false);
    ok('数字 1 → o1', one.kind === 'selected' && one.selected[0] === 'o1', JSON.stringify(one));

    const two = askAnswer.parseAnswer('2,3', OPTS, true);
    ok('多选 2,3 → o2,o3', two.kind === 'selected' && two.selected.join(',') === 'o2,o3', JSON.stringify(two));

    const singleMany = askAnswer.parseAnswer('2,3', OPTS, false);
    ok('单选却给了两个 → 不猜，让他重说', singleMany.kind === 'unclear' && singleMany.reason === 'multiple', JSON.stringify(singleMany));

    const letter = askAnswer.parseAnswer('B', OPTS, false);
    ok('字母 B → o2', letter.kind === 'selected' && letter.selected[0] === 'o2', JSON.stringify(letter));

    const letterCn = askAnswer.parseAnswer('b方案', OPTS, false);
    ok('「b方案」→ o2', letterCn.kind === 'selected' && letterCn.selected[0] === 'o2', JSON.stringify(letterCn));

    const cn = askAnswer.parseAnswer('第二个', OPTS, false);
    ok('「第二个」→ o2', cn.kind === 'selected' && cn.selected[0] === 'o2', JSON.stringify(cn));

    const cn1 = askAnswer.parseAnswer('第一个方案', OPTS, false);
    ok('「第一个方案」→ o1', cn1.kind === 'selected' && cn1.selected[0] === 'o1', JSON.stringify(cn1));

    const cn2 = askAnswer.parseAnswer('三', OPTS, false);
    ok('「三」→ o3', cn2.kind === 'selected' && cn2.selected[0] === 'o3', JSON.stringify(cn2));

    const pickA = askAnswer.parseAnswer('选A', OPTS, false);
    ok('「选A」→ o1', pickA.kind === 'selected' && pickA.selected[0] === 'o1', JSON.stringify(pickA));

    const label = askAnswer.parseAnswer('保留旧代码', OPTS, false);
    ok('完整 label → 选中', label.kind === 'selected' && label.selected[0] === 'o1', JSON.stringify(label));

    const inSentence = askAnswer.parseAnswer('我选保留旧代码', OPTS, false);
    ok('整句不是完整 label → 当原话交给模型（不猜）', inSentence.kind === 'custom' && /我选保留旧代码/.test(inSentence.text), JSON.stringify(inSentence));

    /* 最关键的一条：否定句不能被子串匹配反着选 */
    const negate = askAnswer.parseAnswer('不要保留旧代码', OPTS, false);
    ok('「不要保留旧代码」→ 不能误选「保留旧代码」', negate.kind === 'custom', JSON.stringify(negate));

    const skip = askAnswer.parseAnswer('那你定吧', OPTS, false);
    ok('「那你定吧」→ 让模型自己定', skip.kind === 'skip', JSON.stringify(skip));

    const vague = askAnswer.parseAnswer('9', OPTS, false);
    ok('选了不存在的 9 → 不硬猜', vague.kind === 'unclear', JSON.stringify(vague));

    const mixed = askAnswer.parseAnswer('用 B 方案但旧代码先留着', OPTS, false);
    ok('选了 B 又带补充 → mixed，两样都保留', mixed.kind === 'mixed' && mixed.selected[0] === 'o2' && /旧代码/.test(mixed.text), JSON.stringify(mixed));

    const custom2 = askAnswer.parseAnswer('把配置里的 timeout 改成 30 秒', OPTS, false);
    ok('完全不对应选项 → custom', custom2.kind === 'custom' && /timeout/.test(custom2.text), JSON.stringify(custom2));

    ok('空输入 → empty', askAnswer.parseAnswer('  ', OPTS, false).kind === 'empty');
  }

  /* ------------------------------------------------------ 3. 渲染给人/给模型 */
  {
    console.log('-- formatQuestion / renderResult');
    const q = askAnswer.formatQuestion('这次改哪一处？', OPTS);
    ok('问题带编号和选项', /1\. 保留旧代码/.test(q) && /3\. 先问你/.test(q), q);
    ok('提示可以回数字/自己说', /回数字/.test(q), q);

    const sel = askAnswer.renderResult('这次改哪一处？', { kind: 'selected', selected: ['o2'] }, OPTS);
    ok('选中 → 明确告诉模型选了哪个', /整份重写/.test(sel) && /明确选择/.test(sel), sel);
    ok('选中 → 不许说成"你建议的"', /不要.*说成「你建议的」|不要说成「你建议的」/.test(sel), sel);

    const mixed = askAnswer.renderResult('q', {
      kind: 'mixed', selected: ['o2'], text: '用 B 方案但旧代码先留着',
    }, OPTS);
    ok('mixed → 选择和原话都出现', /整份重写/.test(mixed) && /旧代码先留着/.test(mixed), mixed);
    ok('mixed → 明说以原话为准', /以他的原话为准/.test(mixed), mixed);

    const skip = askAnswer.renderResult('q', { kind: 'skip' }, OPTS);
    ok('skip → 让模型自己挑并说明', /自己决定/.test(skip) && /不要再问/.test(skip), skip);

    const custom = askAnswer.renderResult('q', { kind: 'custom', text: '用 C 写法' }, OPTS);
    ok('custom → 原话为准', /原话/.test(custom) && /以原话为准/.test(custom), custom);

    const timeout = askAnswer.renderResult('q', { kind: 'timeout', waitSeconds: 120 }, OPTS);
    ok('超时 → 自己接着干', /最合理/.test(timeout) && /120 秒/.test(timeout), timeout);

    const aborted = askAnswer.renderResult('q', { kind: 'aborted' }, OPTS);
    ok('取消 → 到此为止', /按了停/.test(aborted), aborted);
  }

  /* ------------------------------------------------------ 4. 工具 handler */
  {
    console.log('-- ask_user 工具');
    const byName = tools.byName('ask_user');
    ok('工具表里有 ask_user', !!byName);
    ok('ask_user 是低风险（不弹审批）', byName && byName.risk === 'low', byName && byName.risk);
    ok('说明里点了「几种都成立 / 差别明显」', byName && /差别明显/.test(byName.description));

    const args = JSON.stringify({
      question: '这次改哪一处？',
      options: [{ label: '保留旧代码' }, { label: '整份重写' }],
    });

    const picked = await tools.call('ask_user', args, {
      ask: async () => ({ kind: 'selected', selected: ['o1'] }),
    });
    ok('老大选了 → 工具成功', picked.ok, picked.text);
    ok('工具结果里带了老大的选择', /保留旧代码/.test(picked.text), picked.text);

    const timed = await tools.call('ask_user', args, {
      ask: async () => ({ kind: 'timeout', waitSeconds: 120 }),
    });
    ok('没人回 → 仍然算成功（模型要接着干）', timed.ok, timed.text);
    ok('并说清是自己替老大定的', /最合理/.test(timed.text), timed.text);

    const aborted = await tools.call('ask_user', args, {
      ask: async () => ({ kind: 'aborted' }),
    });
    ok('老大按停 → 工具失败/终止', !aborted.ok && /按了停/.test(aborted.text), aborted.text);

    const noOne = await tools.call('ask_user', args, {});
    ok('没人可问 → 拒绝，不假装问过', !noOne.ok && /没有可以问/.test(noOne.text), noOne.text);

    const badOpts = await tools.call('ask_user', JSON.stringify({
      question: 'q', options: [{ label: '只有一个' }],
    }), { ask: async () => ({ kind: 'skip' }) });
    ok('一个选项 → 工具直接拒绝', !badOpts.ok && /2–6/.test(badOpts.text), badOpts.text);
  }

  /* ------------------------------------------------------ 5. loop 接线 */
  {
    console.log('-- loop 把 askUser 接进 ctx');
    const seen = [];
    let call = 0;
    const out = await loop.runTurn({
      system: 'sys',
      history: [],
      askUser: async (req) => {
        ok('loop 把问题原样传给 askUser', req.question === '改哪一处？', req.question);
        return { kind: 'selected', selected: ['o1'] };
      },
      ask: async (req) => {
        seen.push(req);
        call += 1;
        if (call === 1) {
          return {
            text: '',
            toolCalls: [{
              id: 'c1',
              type: 'function',
              function: {
                name: 'ask_user',
                arguments: JSON.stringify({
                  question: '改哪一处？',
                  options: [{ label: '保留旧代码' }, { label: '整份重写' }],
                }),
              },
            }],
          };
        }
        return { text: '按保留旧代码做了', toolCalls: [] };
      },
    });

    ok('一共问了两轮模型', seen.length === 2, String(seen.length));
    const toolMsg = (seen[1].messages || []).filter((m) => m.role === 'tool');
    ok('工具结果回给了模型', toolMsg.length === 1, JSON.stringify(toolMsg).slice(0, 120));
    ok('结果里有老大的选择', toolMsg[0] && /保留旧代码/.test(toolMsg[0].content), toolMsg[0] && toolMsg[0].content.slice(0, 60));
    ok('tool_call_id 对得上', toolMsg[0] && toolMsg[0].tool_call_id === 'c1');
    ok('最终正文交出去', out.text === '按保留旧代码做了', out.text);
  }

  /* ------------------------------------------------------ 6. tailNote */
  {
    console.log('-- tailNote 不进 system / 不进 convo');
    const seen = [];
    const tail = '（这是系统提示，不是老大说的）\n【现在】2026 年 1 月 1 日 12:00';
    await loop.runTurn({
      system: 'SYS',
      history: [{ role: 'user', content: '你好' }],
      tailNote: tail,
      ask: async (req) => { seen.push(req); return { text: '在呢', toolCalls: [] }; },
    });
    const msgs = seen[0].messages;
    ok('system 只有一条且是原样', msgs.filter((m) => m.role === 'system').length === 1 && msgs[0].content === 'SYS');
    ok('tailNote 在请求最后', msgs[msgs.length - 1].content === tail, msgs[msgs.length - 1].content);
    ok('tailNote 是 user 角色（不冒充 system）', msgs[msgs.length - 1].role === 'user');
    ok('tailNote 没被塞进历史', !msgs.some((m) => m.role === 'assistant'));
  }

  console.log('\n' + (total - bad) + '/' + total + ' 通过');
  process.exit(bad ? 1 : 0);
})().catch((e) => {
  console.error('测试自身炸了：' + ((e && e.stack) || e));
  process.exit(1);
});
