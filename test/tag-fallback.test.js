/* 裸名标记兜底：她漏写 use: 的时候，名字不许原样打在气泡上。
 *
 * 为什么单独一个文件（而不是塞进 mood-splitter.test.js）：
 *   这个文件要 setCatalog 注入清单，而 deepseek.js 的 CATALOG 是模块级单例 ——
 *   注进去就收不回来了，会把 mood-splitter 里「正文带方括号 [1] 要原样保留」
 *   那几条一起带偏。各跑各的进程最干净。
 *
 * 线上症状（老大报的）：气泡里冒出「闭眼口水，吐魂，害羞」这种字。
 *   以前气泡 1.2 秒就被收走，只看到开头几个字，所以一直没撞见；
 *   修好停留时间之后，这些漏网的标记就整条露出来了。
 *
 * 两层都必须测：流式那层（feed 的 LOOSE_HEAD_RE）和 strip 那层（全篇兜底）。
 *   只测流式的话，strip 里删掉兜底也看不出来 —— 第一版就是这么漏的。
 *
 * 跑法：node test/tag-fallback.test.js
 */
const Module = require('module');
const orig = Module._load;
Module._load = function (req) {
  if (req === 'electron') {
    return {
      app: { getPath: () => require('os').tmpdir() },
      safeStorage: {
        isEncryptionAvailable: () => false,
        encryptString: () => Buffer.from(''),
        decryptString: () => '',
      },
    };
  }
  return orig.apply(this, arguments);
};

const dsai = require('../deepseek.js');
const catalog = require('../catalog.js');

/* 一份和网页版同形的清单：表情 + 动作 + 眼镜 + 小贴纸 */
const menu = {
  expressions: [
    '开心兴奋', '脸红', '闭眼口水', '吐舌', '调皮', '晕晕', '呆呆眼', '爱心眼',
    '生气', '悲伤', '哭', '阴暗', '流汗', '问号', '感叹号', '星星眼',
  ].map((name) => ({ name: name, cat: '表情' })).concat([
    { name: '墨镜', cat: '眼镜' },
    { name: '吐魂', cat: '小贴纸' },
    { name: '心跳', cat: '小贴纸' },
    { name: '兔兔贴纸', cat: '小贴纸' },
    { name: '情绪花花', cat: '小贴纸' },
  ]),
  motions: [{ name: 'Idle' }, { name: '吹泡泡糖', label: '吹泡泡糖' }],
};
dsai.setCatalog(catalog.build(menu));

/* n=名字，full=她的原始输出，text=气泡上该看到的，uses=该执行的动作 */
const CASES = [
  { n: '裸名两个（老大看到的就是这个）', full: '[闭眼口水][吐魂]\n老大我累了', text: '老大我累了', uses: ['闭眼口水', '吐魂'] },
  { n: '裸名全角方括号', full: '【闭眼口水】老大我累了', text: '老大我累了', uses: ['闭眼口水'] },
  { n: '类别前缀写错', full: '[贴纸:吐魂]老大', text: '老大', uses: ['吐魂'] },
  { n: '类别前缀 + 全角冒号', full: '[表情：害羞]老大你好', text: '老大你好', uses: ['脸红'] },
  { n: '动作名裸写', full: '[吹泡泡糖]给你吹一个', text: '给你吹一个', uses: ['吹泡泡糖'] },
  { n: '标准写法仍然好使', full: '[use:闭眼口水][use:吐魂]\n老大我累了', text: '老大我累了', uses: ['闭眼口水', '吐魂'] },
  { n: '全角 use:', full: '【use:闭眼口水】老大', text: '老大', uses: ['闭眼口水'] },
  { n: '只有裸名没正文', full: '[害羞]', text: '', uses: ['脸红'] },
  { n: '裸名写正文结尾', full: '好累哦\n[吐魂]', text: '好累哦', uses: [] },

  /* ---- 下面这些是"不许误伤"：正文里的括号不是标记 ---- */
  { n: '方括号数字', full: '我数了 [1] 个', text: '我数了 [1] 个', uses: [] },
  { n: '方括号中文备注', full: '[注] 这是备注', text: '[注] 这是备注', uses: [] },
  { n: '圆括号插话', full: '（他说的）老大你好', text: '（他说的）老大你好', uses: [] },
  { n: '方括号乱词', full: '[链接] 在这儿', text: '[链接] 在这儿', uses: [] },
  { n: '像名字但不是（不许包含匹配）', full: '[脸红红]嘿嘿', text: '[脸红红]嘿嘿', uses: [] },
  { n: '格式写坏还是原样', full: '[mood]\n随便吧', text: '[mood]\n随便吧', uses: [] },
];

function split(full, size) {
  const sp = dsai.createMoodSplitter({});
  for (let i = 0; i < full.length; i += size) sp.feed(full.slice(i, i + size));
  sp.flush();
  return { text: sp.text, uses: sp.uses.map((u) => u.name) };
}

const SIZES = [1, 2, 3, 5, 1000];
let bad = 0;
let total = 0;

/* 第一层：流式（切法全跑一遍） */
for (const c of CASES) {
  const rows = [];
  for (const size of SIZES) {
    total++;
    const r = split(c.full, size);
    const p = [];
    if (r.text !== c.text) p.push('text=' + JSON.stringify(r.text));
    if (JSON.stringify(r.uses) !== JSON.stringify(c.uses)) p.push('uses=' + JSON.stringify(r.uses));
    if (p.length) { bad++; rows.push(size + ':' + p.join(' ')); }
  }
  console.log((rows.length ? 'FAIL ' : 'pass ') + c.n + (rows.length ? '  -> ' + rows.join(' | ') : ''));
}

/* 第二层：stripMoodTags 全篇兜底（不经流式）。
 * 这一层是"已经流出去的字"的最后一道闸 —— 正文中段/结尾的标记只有它管得着。 */
{
  const rows = [];
  for (const c of CASES) {
    total++;
    const got = dsai.stripMoodTags(c.full);
    if (got !== c.text) { bad++; rows.push(c.n + ' -> ' + JSON.stringify(got)); }
  }
  console.log((rows.length ? 'FAIL ' : 'pass ') + 'stripMoodTags 全篇兜底（不经流式）'
    + (rows.length ? '  -> ' + rows.join(' | ') : ''));
}

/* 不带括号的名字是台词，一个字都不许动 */
{
  total++;
  const r = split('我有点害羞，也累了', 3);
  const ok = r.text === '我有点害羞，也累了' && r.uses.length === 0;
  if (!ok) bad++;
  console.log((ok ? 'pass ' : 'FAIL ') + '不带括号的名字当台词保留');
}

/* tool 结果、历史回放这些不经过 splitter 的文本，也走同一个 strip */
{
  total++;
  const got = dsai.stripMoodTags('[闭眼口水][吐魂]\n老大我累了');
  const ok = got === '老大我累了';
  if (!ok) bad++;
  console.log((ok ? 'pass ' : 'FAIL ') + 'stripMoodTags 直接调用也会摘  -> ' + JSON.stringify(got));
}

/* 提示词别再教她「写了会原样打在气泡上」——现在是代码兜底擦掉 */
{
  total++;
  const p = dsai.systemPrompt({ active: [] });
  const ok = p.indexOf('只会原样打在气泡上') < 0;
  if (!ok) bad++;
  console.log((ok ? 'pass ' : 'FAIL ') + '提示词不再承诺「原样打在气泡上」');
}

/* 第三种形态：整行旁白。
 *   她有时候不用方括号，直接写「脸红」单占一行、或者 *脸红* / **脸红** 强调一下。
 *   判据是「整行就是这个名字」，所以「我有点脸红」「我*脸红*了」这种台词不许动。
 *   这一层只有 stripMoodTags 管得着（流式那层要方括号才认）。 */
{
  const rows = [];
  const T = [
    ['*脸红*', ''],
    ['**脸红**', ''],
    ['_脸红_', ''],
    ['表情:脸红', ''],
    ['脸红\n老大你回来啦', '老大你回来啦'],
    ['**闭眼口水**\n老大我累了', '老大我累了'],
    /* ---- 不许误伤 ---- */
    ['我有点脸红', '我有点脸红'],
    ['我*脸红*了', '我*脸红*了'],
    ['脸红红', '脸红红'],
    ['脸红包', '脸红包'],
    ['（他说的）', '（他说的）'],
    ['我数了 [1] 个', '我数了 [1] 个'],
  ];
  for (const [full, want] of T) {
    total++;
    const got = dsai.stripMoodTags(full);
    if (got !== want) { bad++; rows.push(JSON.stringify(full) + ' -> ' + JSON.stringify(got)); }
  }
  /* 只回一个裸词（老大问心情、她答「开心」）：那是话，不能擦成空气 */
  total++;
  const one = dsai.stripMoodTags('开心');
  if (one !== '开心') { bad++; rows.push('单个裸词「开心」被擦空了 -> ' + JSON.stringify(one)); }
  console.log((rows.length ? 'FAIL ' : 'pass ') + 'markdown 强调 / 整行旁白'
    + (rows.length ? '  -> ' + rows.join(' | ') : ''));
}

/* 提示词得明说：正文里不许写旁白（否则代码擦掉，老大一个字看不见） */
{
  total++;
  const p = dsai.systemPrompt({ active: [] });
  const ok = p.indexOf('别写（脸红）这种括号提示') >= 0 || p.indexOf('只活在方括号里') >= 0;
  if (!ok) bad++;
  console.log((ok ? 'pass ' : 'FAIL ') + '提示词禁止正文写旁白');
}

console.log('\n' + (total - bad) + '/' + total + ' 通过' + (bad ? '，失败 ' + bad : ''));
process.exit(bad ? 1 : 0);
