/* 打印 model 实际看到的提示词里「表情 / 行头」那两段，用来核对语义有没有写进去 */
'use strict';
const catalog = require('../catalog.js');

const mock = {
  motions: [
    { name: 'Idle', label: '待机' },
    { name: 'chuipaopao', label: '吹泡泡糖' },
  ],
  expressions: [
    ['吐舌', '表情'], ['呆呆眼', '表情'], ['哭', '表情'], ['开心兴奋', '表情'],
    ['悲伤', '表情'], ['感叹号', '表情'], ['星星眼', '表情'], ['晕晕', '表情'],
    ['流汗', '表情'], ['爱心眼', '表情'], ['生气', '表情'], ['脸红', '表情'],
    ['调皮', '表情'], ['闭眼口水', '表情'], ['问号', '表情'], ['阴暗', '表情'],
    ['圆眼镜', '眼镜'], ['墨镜', '眼镜'], ['方眼镜', '眼镜'], ['椭圆眼镜', '眼镜'],
    ['单边马尾', '装扮'], ['头箍', '装扮'], ['深色桌布', '装扮'],
    ['love', '道具'], ['双手比耶', '道具'], ['喵喵手~喵~动画', '道具'],
    ['巴菲', '道具'], ['手机换色', '道具'], ['蛋包饭', '道具'],
    ['魔爪', '道具'], ['魔爪换色', '道具'], ['鲸鱼', '道具'], ['鲸鱼放桌上', '道具'],
    ['兔兔贴纸', '小贴纸'], ['吐魂', '小贴纸'], ['心跳', '小贴纸'],
    ['情绪花花', '小贴纸'], ['猫猫贴纸', '小贴纸'], ['蝴蝶结贴纸', '小贴纸'],
  ].map(([name, cat]) => ({ name, cat })),
  categories: [],
};

const c = catalog.build(mock);
const text = c.prompt({ active: [] });

const start = text.indexOf('【你脸上的表情');
const end = text.indexOf('【你现在身上');
console.log(text.slice(start, end).trim());

/* 自检：16 个表情名是不是都真的出现在了提示词里 */
const moods = mock.expressions.filter((e) => e.cat === '表情').map((e) => e.name);
const missing = moods.filter((m) => !text.includes(m));
console.log('\n表情总数 = ' + moods.length + '，提示词里缺失：' + (missing.length ? missing.join('、') : '无'));

/* 自检：有几个表情真的拿到了「→ 它」这种情绪说明 */
const withHint = moods.filter((m) => new RegExp('→' + m + '[；。]').test(text));
console.log('有情绪说明的表情 = ' + withHint.length + ' / ' + moods.length);
console.log('仍无说明：' + (moods.filter((m) => withHint.indexOf(m) < 0).join('、') || '无'));

/* 自检：小贴纸是不是每件都有情境说明 */
const stickers = mock.expressions.filter((e) => e.cat === '小贴纸').map((e) => e.name);
const noHint = stickers.filter((n) => !new RegExp(n + '[／/]?' + '|' + n + '=').test(text));
console.log('小贴纸 = ' + stickers.length + ' 件，没进语义说明的：' + (noHint.join('、') || '无'));
console.log('提示词总长 = ' + text.length + ' 字（上限 2000）');
