/* 真 API 实测：老大给的 6 个新语义，和容易撞的同族表情，模型到底挑哪个。
 * 只读不写，跑完打印，不碰任何线上状态。 */
'use strict';
const { app } = require('electron');
const ds = require('../deepseek.js');
const catalog = require('../catalog.js');

/* 清单照真机抄（16 表情 / 4 眼镜 / 3 装扮 / 10 道具 / 6 小贴纸 / 5 互动 / 7 动作） */
const EXPR = [
  '吐舌', '呆呆眼', '哭', '开心兴奋', '悲伤', '感叹号', '星星眼', '晕晕',
  '流汗', '爱心眼', '生气', '脸红', '调皮', '闭眼口水', '问号', '阴暗',
];
const WEARS = [
  ['圆眼镜', '眼镜'], ['墨镜', '眼镜'], ['方眼镜', '眼镜'], ['椭圆眼镜', '眼镜'],
  ['单边马尾', '装扮'], ['头箍', '装扮'], ['深色桌布', '装扮'],
  ['love', '道具'], ['双手比耶', '道具'], ['喵喵手~喵~动画', '道具'],
  ['巴菲', '道具'], ['手机换色', '道具'], ['蛋包饭', '道具'],
  ['魔爪', '道具'], ['魔爪换色', '道具'], ['鲸鱼', '道具'], ['鲸鱼放桌上', '道具'],
  ['兔兔贴纸', '小贴纸'], ['吐魂', '小贴纸'], ['心跳', '小贴纸'],
  ['情绪花花', '小贴纸'], ['猫猫贴纸', '小贴纸'], ['蝴蝶结贴纸', '小贴纸'],
  ['挤', '互动'], ['撤回', '互动'], ['橡皮', '互动'], ['点菜按下', '互动'], ['画笔', '互动'],
].map(function (p) { return { name: p[0], cat: p[1] }; });

const MENU = {
  motions: [
    { name: 'Idle', label: '待机' },
    { name: 'chuipaopao', label: '吹泡泡糖' },
    { name: '鲸鱼喷水', label: '鲸鱼喷水' },
    { name: '自拍手机', label: '自拍手机（开盖）' },
    { name: '挤番茄酱', label: '挤番茄酱 Moe moe Q~' },
    { name: '自拍动画', label: '自拍动画' },
    { name: '快速自拍', label: '快速自拍' },
    { name: '重锤出击', label: '重锤出击' },
  ],
  expressions: EXPR.map(function (n) { return { name: n, cat: '表情' }; }).concat(WEARS),
  categories: [],
};

/* 每句都特意踩在两三个表情的边界上 */
const CASES = [
  ['晕晕', '今天的会从九点开到十二点，中间换三个议题，每个都要我重新讲一遍背景，最后还让我总结成一页纸'],
  ['呆呆眼', '你突然凑这么近干嘛'],
  ['哭', '我妈把我养了五年的狗偷偷送人了，我今天才知道'],
  ['阴暗', '算了，反正也没人问我'],
  ['闭眼口水', '我今天一整天啥也没干，就想躺着，动都不想动'],
  ['爱心眼', '我好喜欢你给我换的这个桌布'],
  ['脸红', '你今天怎么这么乖，真听话'],
];

app.whenReady().then(async () => {
  const key = ds.getApiKey();
  if (!key) {
    console.error('✗ 没读到 API Key（桌面版里没填过的话这条测不了）');
    app.exit(1);
    return;
  }

  const cat = catalog.build(MENU);
  ds.setCatalog(cat);
  const sys = ds.systemPrompt({ active: [] });
  console.log('提示词长度 = ' + sys.length + ' 字\n');

  let hit = 0;

  for (let i = 0; i < CASES.length; i++) {
    const want = CASES[i][0];
    const say = CASES[i][1];
    await new Promise(function (resolve) {
      const used = [];
      let talk = '';
      ds.stream({
        apiKey: key,
        model: ds.model(),
        messages: [
          { role: 'system', content: sys },
          { role: 'user', content: say },
        ],
        onUse: function () {
          const strs = Array.prototype.slice.call(arguments).filter(function (x) { return typeof x === 'string'; });
          if (strs.length) used.push(strs.join('|'));
        },
        onDelta: function (t) { talk += t; },
        onDone: function () {
          const ok = used.some(function (u) { return u.indexOf(want) >= 0; });
          if (ok) hit++;
          console.log('老大：' + say);
          console.log('  她的标记：' + (used.length ? used.join(' , ') : '（一个都没有）'));
          console.log('  她说：' + talk.replace(/\s+/g, ' ').trim());
          console.log('  ' + (ok ? 'pass' : 'MISS') + ' 期望「' + want + '」\n');
          resolve();
        },
        onFail: function (e) {
          console.log('✗ 这句失败了：' + (e && e.message) + '\n');
          resolve();
        },
      });
    });
  }

  console.log('—— 命中 ' + hit + ' / ' + CASES.length + ' 句符合预期 ——');
  app.exit(0);
}).catch(function (e) {
  console.error('✗ 异常：' + (e && e.message));
  app.exit(1);
});
