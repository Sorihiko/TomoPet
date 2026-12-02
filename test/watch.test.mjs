/**
 * 看你打 osu! 的服务（core/watch.js）。照搬 SurfCore plugins/surfcore/scripts/test-osu-watch.mjs 的 3–7 段，
 * 桩换成本项目的依赖（人设 / 模型 / 语音 / 字幕窗口 / 桌面角色 / 小结）。
 *
 * 不连真的 tosu、不调真的模型和语音：喂假的对局数据，用假的依赖。数据目录在临时文件夹里。
 * 钉住的事：
 *   1. 说给模型听的话（describeEvent / mapDetail / 尺子 / 他她TA）。
 *   2. 什么时候开口、什么时候闭嘴：间隔、每首上限、每天上限、过时丢弃、排队；说了没人看见 / 听见时不调模型。
 *   3. 字幕 / 气泡 / 只念 三种输出；语音失败只出字；OBS counter 同步。
 *   4. 成绩落盘；一场打完只记一条小结。
 *   5. 只连本机的 tosu；连不上要在状态里说清楚怎么办。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'osu-pet-watch-'));
process.env.OSU_PET_HOME = sandbox;
const watch = await import('../core/watch.js');
const { DEFAULTS } = await import('../core/config.js');
// 这些测试按原来那套说话频率写的（2026-11-22 默认值改成了用户给的那套：间隔 10 秒、每首 10 句、念出来……），这里固定住原来的值
const TEST_WATCH = { output: 'subtitle', voice: false, minGapSec: 40, perSongMax: 3, dailyLimit: 150, headsUp: 'off', headsUpMax: 4 };
const { normalizeSnapshot } = await import('../core/events.js');
const { frame, kinds } = await import('./fixtures.mjs');
const PLAYS = path.join(sandbox, 'plays.json');
const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

// ── 1. 说给模型听的话 ────────────────────────────────────────────────────────
const event = (kind, extra = {}) => ({
  kind, at: 0, replay: false, retries: 0, progress: 0.5, acc: 97.42, miss: 2, combo: 0, peakCombo: 486, mods: 'HD',
  map: { title: 'SONG_TITLE', artist: 'ARTIST', version: 'Insane', stars: 4.83, maxCombo: 800 }, ...extra,
});
{
  const finish = watch.describeEvent(event('finish', { rank: 'A', pp: 151, progress: 1 }));
  for (const wanted of ['他打完了《SONG_TITLE》 [Insane]', '开了 HD，4.83 星', '评级 A', '97.42%', '486 / 800', 'miss 2 个', '151pp']) assert.ok(finish.includes(wanted), `缺「${wanted}」：${finish}`);
  assert.ok(watch.describeEvent(event('finish', { fullCombo: true })).includes('全连'));
  // 评级是 tosu 的代号（X / XH / SH）：翻成 SS / 银SS / 银S，不带长解释（2026-11-30 用户，真机 plays.json 里有一把 SH）
  {
    const rankOf = (rank) => watch.describeEvent(event('finish', { rank, progress: 1 }));
    assert.ok(rankOf('X').includes('评级 SS，'), rankOf('X'));
    assert.ok(rankOf('XH').includes('评级 银SS，') && !rankOf('XH').includes('银色'), rankOf('XH'));
    assert.ok(rankOf('SH').includes('评级 银S，') && !/评级 SH|评级 X/.test(rankOf('SH')), rankOf('SH'));
    assert.ok(rankOf('A').includes('评级 A，') && rankOf('').includes('评级 ?'), rankOf('A'));
  }
  assert.ok(watch.describeEvent(event('combo-break', { lostCombo: 312 })).includes('312 连断了（打到 50%）'));
  // 打的过程中给游戏自己算的评级（用短的叫法），开局 / 结束不给（2026-11-30 用户：评级看 300 的比例，别从准确率推）
  for (const kind of ['combo', 'combo-break', 'acc-drop', 'break', 'rank-up', 'rank-down']) {
    const line = watch.describeEvent(event(kind, { rank: 'SH', lostCombo: 300, mark: 500, new100: 3, n100: 9, accFrom: 99, seconds: 6, from: 2, to: 1, players: 4 }));
    assert.ok(line.includes('按现在的判定是 银S（游戏自己算的）。'), `${kind}：${line}`);
  }
  assert.ok(watch.describeEvent(event('combo', { rank: 'A', mark: 500 })).includes('按现在的判定是 A（游戏自己算的）'));
  assert.ok(!watch.describeEvent(event('combo', { mark: 500 })).includes('判定是'), '读不到不写');
  for (const kind of ['start', 'finish', 'fail', 'quit']) assert.ok(!watch.describeEvent(event(kind, { rank: 'A' })).includes('按现在的判定'), kind);
  // 模型省掉了连击数的单位（2026-11-20 真机气泡：「啊 998 断了」）：补上 combo；带了单位的、别的数不动。
  {
    const cb = { kind: 'combo-break', lostCombo: 998 };
    const cases = [
      ['啊 998 断了', '啊 998 combo 断了'], ['998断了', '998 combo 断了'], ['啊998！', '啊998 combo！'], ['998', '998 combo'],
      ['998 连断了', '998 连断了'], ['998连没了', '998连没了'], ['998combo 没了', '998combo 没了'], ['998 Combo', '998 Combo'], ['连击 998 就断', '连击 998 就断'],
      ['可惜 998x', '可惜 998x'], ['1998 年的歌', '1998 年的歌'], ['9980 分', '9980 分'], ['99.8% 还行', '99.8% 还行'], ['998 和 998', '998 combo 和 998 combo'],
    ];
    for (const [input, out] of cases) assert.equal(watch.unitizeCombo(input, cb), out, input);
    assert.equal(watch.unitizeCombo('刚过 500 稳住', { kind: 'combo', mark: 500 }), '刚过 500 combo 稳住');
    // 50 / 100 / 300 也是判定：当判定用的不加单位（2026-11-30 复核：「一个100都没有」被改成「一个100 combo 都没有」）
    const c100 = { kind: 'combo', mark: 100 };
    const judged = [
      ['过100了，一个100都没有！', '过100 combo 了，一个100都没有！'], ['还是满准，100都没出', '还是满准，100都没出'], ['100连了，一个100都没出', '100连了，一个100都没出'],
      ['连击过100，0个100', '连击过100 combo，0个100'], ['100了还没出100', '100 combo 了还没出100'], ['100和50都没有', '100和50都没有'], ['刚过 100 稳住', '刚过 100 combo 稳住'],
    ];
    for (const [input, out] of judged) assert.equal(watch.unitizeCombo(input, c100), out, input);
    assert.equal(watch.unitizeCombo('过300了，还全是300！', { kind: 'combo', mark: 300 }), '过300 combo 了，还全是300！');
    assert.equal(watch.unitizeCombo('出了几个50', { kind: 'combo-break', lostCombo: 50 }), '出了几个50');
    assert.equal(watch.unitizeCombo('998 断了', { kind: 'finish' }), '998 断了', '别的时刻不动');
    assert.equal(watch.unitizeCombo('998 断了', { kind: 'combo-break', lostCombo: null }), '998 断了');
  }
  assert.ok(watch.describeEvent(event('combo', { mark: 500 })).includes('连击刚过 500'));
  assert.ok(watch.describeEvent(event('retry', { retries: 6, before: { progress: 0.8, acc: 95, miss: 4 } })).includes('第 6 次重开') && watch.describeEvent(event('retry', { retries: 6, before: { progress: 0.8 } })).includes('打到 80%'));
  assert.ok(watch.describeEvent(event('fail')).includes('没血了'));
  // 开着 PF / SD 失败是一失误就判失败，不是没血了（2026-11-30）
  assert.ok(watch.describeEvent(event('fail', { mods: 'PF', miss: 0 })).includes('开着 PF（Perfect：出一个不是 300 的') && !watch.describeEvent(event('fail', { mods: 'PF' })).includes('，没血了'));
  assert.ok(watch.describeEvent(event('fail', { mods: 'SDDT' })).includes('开着 SD（Sudden Death'));
  assert.ok(watch.describeEvent(event('fail', { mods: 'SDPF' })).includes('开着 PF'), 'SDPF 按 PF 说');
  assert.ok(watch.describeEvent(event('fail', { mods: 'HDDT' })).includes('，没血了，失败（打到 50%）'));
  // 退出：照真的进度说（2026-11-30，真机有打到 89%、92% 才退的，原来一律「打到一半」）
  assert.ok(watch.describeEvent(event('quit')).includes('，打到一半左右退出了（打到 50%）'));
  assert.ok(watch.describeEvent(event('quit', { progress: 0.92 })).includes('都快打完了，却退出了（打到 92%）'));
  assert.ok(watch.describeEvent(event('quit', { progress: 0.72 })).includes('打了一大半退出了'));
  assert.ok(watch.describeEvent(event('quit', { progress: 0.31 })).includes('打了不到一半就退出了'));
  assert.ok(!watch.describeEvent(event('quit', { progress: 0.92 })).includes('一半'));
  assert.ok(watch.describeEvent(event('start', { retries: 3 })).includes('已经重开了 3 次'));
  assert.equal(watch.describeEvent({ kind: 'unknown', map: {} }), '');
  // 他 / 她 / TA：玩家的称呼在设置里改。
  assert.ok(watch.describeEvent(event('fail'), { pronoun: '她' }).startsWith('她打《SONG_TITLE》'));
  // 自己写的称呼（2026-11-27：「可以叫我大狗」）
  assert.ok(watch.describeEvent(event('fail'), { pronoun: '大狗' }).startsWith('大狗打《SONG_TITLE》'));
  assert.ok(watch.describeEvent(event('finish', { multi: true, place: { rank: 2, players: 8 } }), { pronoun: 'TA' }).includes('TA排第 2'));
  // 还能不能 SS（2026-11-30 朋友那边：99% 准确率时她说「99acc 稳住就能SS了」）：打的过程中直接告诉她
  {
    const NO_SS = '已经不可能 SS 了';
    const CAN_SS = '打完就是 SS';
    const clean = { acc: 100, n100: 0, n50: 0, miss: 0 };
    assert.ok(watch.ssChance({ acc: 99.1, n100: 3, n50: 0, miss: 0 }).includes(NO_SS), '99% 准确率：出过 100 就不可能 SS');
    assert.ok(watch.ssChance({ ...clean, n50: 1 }).includes(NO_SS));
    assert.ok(watch.ssChance({ ...clean, miss: 1 }).includes(NO_SS));
    assert.ok(watch.ssChance({ acc: 99.99 }).includes(NO_SS), '读不到个数时看准确率');
    assert.ok(watch.ssChance(clean).includes(CAN_SS), '一个都没漏：还有机会 SS');
    assert.equal(watch.ssChance({}), '', '都读不到就不写');
    for (const kind of ['combo', 'combo-break', 'acc-drop', 'break', 'rank-up', 'rank-down']) {
      assert.ok(watch.describeEvent(event(kind, { acc: 99.1, n100: 3, n50: 0, miss: 0, lostCombo: 300, mark: 500, from: 2, to: 1, players: 4, new100: 3, new50: 0, accFrom: 99.8, seconds: 8 })).includes(NO_SS), `${kind}：带上不可能 SS`);
      assert.ok(watch.describeEvent(event(kind, { ...clean, lostCombo: 300, mark: 500, from: 2, to: 1, players: 4, new100: 0, new50: 0, accFrom: 100, seconds: 8 })).includes(CAN_SS), `${kind}：带上还能 SS`);
    }
    for (const kind of ['start', 'finish', 'fail', 'quit', 'retry']) {
      const text = watch.describeEvent(event(kind, { acc: 99.1, n100: 3, rank: 'S', before: { progress: 0.5, acc: 99, miss: 0 } }));
      assert.ok(!text.includes(NO_SS) && !text.includes(CAN_SS), `${kind}：不带（开局还没打、结束时有真的评级）`);
    }
    // 滑条断了：stable 要等滑条结束才判 100，这一刻 100 还是 0 个、准确率还是 100%——照样不可能 SS（2026-11-30）
    assert.ok(watch.ssChance({ ...clean, sliderBreak: true }).includes('断过滑条'), '断在滑条上的那一下');
    assert.ok(watch.ssChance({ ...clean, sliderBreaks: 1 }).includes(NO_SS), '之前断过滑条');
    assert.ok(watch.ssChance({ ...clean, sliderBreaks: 0, fcAlive: false }).includes(NO_SS), '连击断过');
    assert.ok(watch.ssChance({ ...clean, sliderBreaks: 0, fcAlive: true }).includes(CAN_SS));
    const slid = watch.describeEvent(event('combo-break', { ...clean, lostCombo: 700, sliderBreak: true, fcLost: true, sliderBreaks: 1, fcAlive: false }));
    assert.ok(slid.includes(NO_SS) && !slid.includes(CAN_SS) && !slid.includes('满准度'), slid);
  }
  // 全连（2026-11-30 用户：从头到尾连击没断就是全连，少接几个滑条尾也算，不是只有满连击才算）
  {
    const FC_ON = '还是全连';
    const FC_OFF = '全连已经没了';
    assert.equal(watch.fcState({}), '', '没有这个字段不写');
    assert.ok(watch.fcState({ fcAlive: true, miss: 0, sliderBreaks: 0 }).includes(FC_ON));
    assert.ok(watch.fcState({ fcAlive: false, miss: 0, sliderBreaks: 1 }).includes('滑条断过，miss 虽然是 0'));
    assert.ok(watch.fcState({ fcAlive: false, miss: 2, sliderBreaks: 0 }).includes('有过 miss'));
    for (const kind of ['combo', 'acc-drop', 'break', 'rank-up', 'rank-down']) {
      const extra = { mark: 500, from: 2, to: 1, players: 4, new100: 1, new50: 0, accFrom: 99.8, seconds: 8, n100: 1, miss: 0 };
      assert.ok(watch.describeEvent(event(kind, { ...extra, fcAlive: true, sliderBreaks: 0 })).includes(FC_ON), `${kind}：全连还在`);
      assert.ok(watch.describeEvent(event(kind, { ...extra, fcAlive: false, sliderBreaks: 1 })).includes(FC_OFF), `${kind}：滑条断过，全连没了`);
    }
    for (const kind of ['start', 'combo-break', 'fail', 'quit']) assert.ok(!/还是全连|全连已经没了/.test(watch.describeEvent(event(kind, { fcAlive: false, sliderBreaks: 1, lostCombo: 300 }))), `${kind}：不带`);
    // 打完：一定说是不是全连，不是的话说为什么
    const fin = (extra) => watch.describeEvent(event('finish', { rank: 'S', progress: 1, acc: 98.28, peakCombo: 1135, map: { title: 'H', version: 'pulse.exe', stars: 5.8, maxCombo: 1146 }, ...extra }));
    assert.ok(fin({ miss: 0, fullCombo: true, sliderBreaks: 0 }).includes('是全连（FC）（少接了几个滑条尾，最大连击 1135 / 1146 也算全连）'), fin({ miss: 0, fullCombo: true }));
    assert.ok(fin({ miss: 0, fullCombo: true, peakCombo: 1146 }).includes('是全连（FC）。'));
    assert.ok(fin({ miss: 0, fullCombo: false, sliderBreaks: 2 }).includes('不是全连：miss 是 0，但滑条断了 2 次'), fin({ miss: 0, fullCombo: false, sliderBreaks: 2 }));
    assert.ok(fin({ miss: 3, fullCombo: false, sliderBreaks: 0 }).includes('不是全连（有 3 个 miss）'));
    assert.ok(fin({ miss: 0, fullCombo: false, sliderBreaks: 0 }).includes('不是全连：miss 是 0，但连击中途断过'));
  }
  // 滑条断要说清楚；全连没了要说出来（用户：「我 sliderbreak 之后她没反应」）。
  const text = watch.describeEvent({ kind: 'combo-break', map: { title: 'T', version: '', stars: 5.58, maxCombo: 732 }, mods: '', progress: 0.4, lostCombo: 80, sliderBreak: true, fcLost: true, acc: 99.1, miss: 0 });
  assert.ok(text.includes('80 连断在了滑条上') && text.includes('全连（FC）就没了'), text);
  assert.ok(!watch.describeEvent({ kind: 'combo-break', map: { title: 'T' }, lostCombo: 80, sliderBreak: false, fcLost: false, acc: 99, miss: 1 }).includes('滑条'));
  // 星数是算上 mod 之后的（用户：「我开完 dt 才 7.12 星，她以为我拿 7.12 星开 dt」）。
  const dt = watch.describeEvent(event('start', { mods: 'DT', map: { title: 'DT_MAP', version: 'Hard', stars: 7.12, maxCombo: 900 } }));
  assert.ok(dt.includes('《DT_MAP》 [Hard]，开了 DT，算上 mod 是 7.12 星') && !dt.includes('7.12 星，开了'), dt);
  const nomod = watch.describeEvent(event('start', { mods: '', map: { title: 'NM_MAP', version: '', stars: 5.4, maxCombo: 900 } }));
  assert.ok(nomod.includes('《NM_MAP》，5.4 星') && !nomod.includes('算上 mod'), nomod);
  assert.ok(watch.describeEvent(event('start', { mods: 'HR', map: { title: 'X', version: '', stars: 0, maxCombo: 0 } })).includes('《X》，开了 HR'), '读不到星数时只说 mod');

  // BPM / AR / CS 和主人自己的尺子（默认值就是用户给的：「240bpm 很快我点不动，140 比较慢」「ar9 以上是普通，9 以下算慢」）。
  assert.deepEqual([240, 230, 210, 180, 150, 140, 0].map((v) => watch.bpmFeel(v)), ['很快，他自己说过 240 左右就点不动了', '很快，他自己说过 240 左右就点不动了', '偏快', '中等', '偏慢', '偏慢', '']);
  // AR：10 以下越低越难读，10 以上才是越高越难（2026-11-20 用户纠正）——「慢 / 快」后面直接写上难不难，不让模型从「偏慢」推出「好打」。
  const AR_SLOW = '偏慢（他觉得 9 以下就算慢；AR 10 以下是越低越难读，这个 AR 更难读）';
  const AR_FAST = '偏快（AR 10 以上越高越难）';
  assert.deepEqual([4.5, 8.5, 9, 9.4, 10, 10.3, 11, 0].map((v) => watch.arFeel(v)), [AR_SLOW, AR_SLOW, '普通', '普通', '普通', AR_FAST, AR_FAST, '']);
  for (const low of [4.5, 8.5]) assert.ok(!/简单|好打|容易/.test(watch.arFeel(low)) && watch.arFeel(low).includes('更难'), 'AR 低不能被说成简单');
  assert.equal(watch.bpmFeel(240, 0), '很快，他自己说过 240 左右就点不动了', '第二个参数不是对象时用默认尺子（防 [].map(bpmFeel)）');
  // 尺子可以改（开源后别人的手感不一样）。
  const mine = { ...DEFAULTS.rulers, bpmVeryFast: 260, bpmVeryFastNote: '', bpmFast: 220, arSlowBelow: 8 };
  assert.deepEqual([240, 260, 210].map((v) => watch.bpmFeel(v, mine)), ['偏快', '很快', '中等']);
  assert.equal(watch.arFeel(8.5, mine), '普通');
  // 难度的分界固定是 10（游戏本身的规律），不跟尺子走；尺子只决定叫不叫「偏慢 / 偏快」。
  assert.equal(watch.AR_PIVOT, 10);
  const loose = { ...DEFAULTS.rulers, arFastAbove: 10.5 };
  assert.deepEqual([watch.arFeel(10.2, loose), watch.arFeel(10.8, loose), watch.arFeel(7, loose)], ['普通', AR_FAST, AR_SLOW], '把「偏快」那条线挪到 10.5：说给她听的规律还是 AR 10');
  assert.equal(watch.arFeel(9.8, { ...DEFAULTS.rulers, arFastAbove: 9.5 }), '偏快', '觉得 9.5 以上就快：可以叫偏快，但 10 以下不说「越高越难」');
  assert.equal(watch.arFeel(10.5, { ...DEFAULTS.rulers, arSlowBelow: 10.8, arFastAbove: 11 }), '偏慢（他觉得 10.8 以下就算慢）', '10 以上觉得慢：只说慢，不说「越低越难」');
  // 尺子自相矛盾（慢的线比快的线还高）时先认「偏慢」，和改之前一样。
  assert.ok(watch.arFeel(8.5, { ...DEFAULTS.rulers, arSlowBelow: 9, arFastAbove: 8 }).startsWith('偏慢'));
  // 新加的说明里不带人称：称呼设成「她 / TA」时不会多出一个对不上的「他」。
  assert.ok(!AR_SLOW.split('；')[1].includes('他') && !AR_FAST.includes('他'));
  assert.equal(watch.mapDetail({ bpm: 140, bpmMin: 140, bpmMax: 140, ar: 8.5, arOriginal: 8.5, cs: 4, csOriginal: 4, rate: 1 }, ''), `BPM 140，偏慢；AR 8.5，${AR_SLOW}；CS 4`);
  // 开了 DT：BPM 和 AR 已经是算上 mod 的，说明白；AR 带上原值。
  // 谱面还没分析完（不知道有没有串）：「点不动」写明说的是串
  assert.equal(watch.mapDetail({ bpm: 240, bpmMin: 240, bpmMax: 240, ar: 10.3, arOriginal: 9, cs: 4, csOriginal: 4, rate: 1.5 }, 'DT'), `BPM 240（算上 DT），很快（这么快的串的话，他自己说过 240 左右就点不动了）；AR 10.3（不开 mod 是 9），${AR_FAST}；CS 4`);
  // 「240 左右就点不动」说的是串（1/4 拍连点），不是谱面 BPM（2026-11-30）：开 DT 的跳图 BPM 261，半拍一下不用连着点
  {
    const DT_JUMPS = { bpm: 261, bpmMin: 261, bpmMax: 261, rate: 1.5 };
    const jumpy = watch.mapDetail(DT_JUMPS, 'DT', undefined, { streamTapBpm: 0 });
    // 不说「不用一直连着点」（2026-11-30 复核：图里有慢一点的串也得连着点），只说串没那么快、最快的多快
    assert.equal(jumpy, 'BPM 261（算上 DT），很快；不过图里没有成段的串');
    assert.equal(watch.mapDetail(DT_JUMPS, 'DT', undefined, { streamTapBpm: 200 }), 'BPM 261（算上 DT），很快；不过图里的串没这么快（最快的串连点 200 BPM）', '串只有 200：不说点不动');
    assert.equal(watch.mapDetail(DT_JUMPS, 'DT', undefined, { streamTapBpm: 255 }), 'BPM 261（算上 DT），很快；最快的串连点到 255 BPM，他自己说过 240 左右就点不动了');
    assert.ok(watch.mapDetail({ bpm: 190, rate: 1 }, '', undefined, { streamTapBpm: 250 }).includes('偏快') === false && watch.mapDetail({ bpm: 190, rate: 1 }, '', undefined, { streamTapBpm: 250 }).includes('最快的串连点到 250 BPM'), '谱面 BPM 不快但有很快的串（1/6、1/8 拍）也说');
    assert.equal(watch.mapDetail({ bpm: 180, rate: 1 }, '', undefined, { streamTapBpm: 180 }), 'BPM 180，中等', '都不快：什么都不加');
    const started = watch.describeEvent(event('start', { mods: 'DT', map: { title: 'ALIVE', version: 'Insane', stars: 7.74, ...DT_JUMPS } }), { mapInfo: { tags: [], profileText: '偏跳图', streamTapBpm: 0 } });
    assert.ok(started.includes('不过图里没有成段的串') && !started.includes('点不动') && !started.includes('不用一直连着点'), started);
  }
  // EZ 是增加难度的 mod，不是降低难度（2026-11-20 用户纠正）。开了 EZ 星数会变小、AR 会变低，模型最容易说反——所以图的描述里直接写明。
  assert.deepEqual(['EZ', 'HDEZ', 'EZDT', 'ez', 'HD,EZ', 'HD EZ'].map((m) => watch.hasMod(m, 'EZ')), [true, true, true, true, true, true]);
  assert.deepEqual(['', 'HD', 'HDDT', 'HR', null, undefined, 'NFSO'].map((m) => watch.hasMod(m, 'EZ')), [false, false, false, false, false, false, false]);
  const EZ_MAP = { title: 'EZ_MAP', version: 'Insane', stars: 3.9, maxCombo: 900, bpm: 180, bpmMin: 180, bpmMax: 180, ar: 4.5, arOriginal: 9, cs: 2, csOriginal: 4, rate: 1 };
  const ezStart = watch.describeEvent(event('start', { mods: 'EZ', map: EZ_MAP }));
  assert.ok(ezStart.includes('《EZ_MAP》 [Insane]，开了 EZ，算上 mod 是 3.9 星（EZ 是增加难度的 mod：它把 AR 压低、圈更难读；EZ 会把星数算低，别拿星数说它简单）'), ezStart);
  // EZ 和 DT 一起开时星数其实是变大的：说明里不能断言「星数变小了」。
  const ezdt = watch.describeEvent(event('start', { mods: 'EZDT', map: { ...EZ_MAP, stars: 6.4, ar: 7.6 } }));
  assert.ok(ezdt.includes('开了 EZDT，算上 mod 是 6.4 星（EZ 是增加难度的 mod') && !ezdt.includes('星数变小'), ezdt);
  assert.ok(ezStart.includes(`AR 4.5（不开 mod 是 9），${AR_SLOW}`), ezStart);
  for (const kind of ['finish', 'fail', 'quit', 'combo-break', 'break', 'retry']) assert.ok(watch.describeEvent(event(kind, { mods: 'HDEZ', map: EZ_MAP, lostCombo: 300, before: {} })).includes('EZ 是增加难度的 mod'), `${kind}：开了 EZ 都带说明`);
  assert.ok(watch.describeEvent(event('start', { mods: 'EZ', map: { title: 'NO_STARS', version: '', stars: 0, maxCombo: 0 } })).includes('《NO_STARS》，开了 EZ（EZ 是增加难度的 mod'), '读不到星数也说明');
  for (const mods of ['', 'HD', 'DT', 'HDHR']) assert.ok(!watch.describeEvent(event('start', { mods, map: EZ_MAP })).includes('EZ 是增加难度'), `${mods || '不开 mod'}：不带 EZ 的说明`);
  // RX / AP / AT 是「替他打」的 mod：每一句都带说明，pp 不算数，RX 不说「点不动」（2026-11-30，summaries.json 里真有 RX 的几场）
  {
    const RX_MAP = { title: 'RX_MAP', version: 'Insane', stars: 7.97, maxCombo: 1200, bpm: 250, bpmMin: 250, bpmMax: 250, ar: 9.8, arOriginal: 9.8, cs: 4, csOriginal: 4, rate: 1 };
    for (const kind of ['start', 'combo', 'combo-break', 'break', 'finish', 'fail', 'quit', 'retry']) {
      const text = watch.describeEvent(event(kind, { mods: 'RX', map: RX_MAP, lostCombo: 300, mark: 500, before: {} }));
      assert.ok(text.includes('RX 是 Relax：游戏自动点，只管瞄准') && text.includes('别拿来夸难度'), `${kind}：${text}`);
    }
    assert.ok(watch.describeEvent(event('finish', { mods: 'HDAP', map: RX_MAP })).includes('AP 是 Autopilot'));
    assert.ok(watch.describeEvent(event('finish', { mods: 'RX', map: RX_MAP, pp: 480, rank: 'S' })).includes('480pp（开了 RX 不算数）'));
    const rxStart = watch.describeEvent(event('start', { mods: 'RX', map: RX_MAP }));
    assert.ok(rxStart.includes('BPM 250，很快；') && !rxStart.includes('点不动'), rxStart);
    assert.ok(watch.describeEvent(event('start', { mods: 'AP', map: RX_MAP })).includes('点不动'), 'AP 还是自己点');
    for (const mods of ['', 'HD', 'DT', 'HDHR']) assert.ok(!/Relax|Autopilot|不算数/.test(watch.describeEvent(event('finish', { mods, map: RX_MAP, pp: 300 }))), `${mods || '不开 mod'}：不带`);
  }
  // 别的 mod（2026-11-30）：只有会改星数的 mod 才写「算上 mod」；BPM 只写变速的那个 mod；HT 的低 AR 照旧说难读、另说节奏放慢了；开了的 mod 各一句
  {
    const M = { title: 'M', version: '', stars: 5.8, maxCombo: 800, bpm: 174, bpmMin: 174, bpmMax: 174, ar: 9.3, arOriginal: 9.3, cs: 4, csOriginal: 4, rate: 1 };
    const hd = watch.describeEvent(event('start', { mods: 'HD', map: M }));
    assert.ok(hd.includes('《M》，开了 HD，5.8 星') && !hd.includes('算上 mod') && hd.includes('mod：HD 是缩圈不显示'), hd);
    for (const mods of ['NF', 'SD', 'HDNF']) assert.ok(!watch.describeEvent(event('start', { mods, map: M })).includes('算上 mod'), `${mods}：不改星数`);
    for (const mods of ['DT', 'HDDT', 'HR', 'HT', 'EZ', 'FL', 'NC']) assert.ok(watch.describeEvent(event('start', { mods, map: M })).includes(`开了 ${mods}，算上 mod 是 5.8 星`), `${mods}：改星数`);
    const nc = watch.mapDetail({ ...M, bpm: 261, rate: 1.5 }, 'HDNC');
    assert.ok(nc.startsWith('BPM 261（算上 NC）'), nc);
    assert.ok(watch.mapDetail({ ...M, bpm: 261, rate: 1.5 }, 'HDDT').startsWith('BPM 261（算上 DT）'));
    const ht = watch.mapDetail({ ...M, bpm: 131, ar: 7.7, arOriginal: 9, rate: 0.75 }, 'HT');
    // 用户的 AR 规矩开 HT 也照旧（10 以下越低越难读），放慢另说（2026-11-30）
    assert.ok(ht.startsWith('BPM 131（算上 HT），偏慢') && ht.includes('AR 7.7（不开 mod 是 9），偏慢（他觉得 9 以下就算慢；AR 10 以下是越低越难读，HT 把 AR 压到这么低，这个 AR 更难读；HT 整首歌放慢了，节奏上是变简单的）'), ht);
    assert.ok(watch.mapDetail({ ...M, bpm: 131, ar: 7.7, arOriginal: 9, rate: 0.75 }, 'DC').includes('DC 把 AR 压到这么低'), 'DC 同 HT');
    assert.ok(watch.mapDetail({ ...M, ar: 4.5, arOriginal: 9 }, 'EZHT').includes('更难读'), 'EZ 和 HT 一起开：AR 低主要是 EZ 压的，照旧说难读');
    assert.equal(watch.modNotes(''), '');
    assert.equal(watch.modNotes('DT'), '', 'DT 别处说过了');
    assert.equal(watch.modNotes('HDHR'), 'mod：HD 是缩圈不显示、圈会淡出，靠读图，星数基本不变；HR 是圈更小、AR 和判定更严，谱面上下翻转。');
    assert.ok(watch.modNotes('NC').includes('NC 就是 DT') && watch.modNotes('HT').includes('降难度') && watch.modNotes('FL').includes('光标附近') && watch.modNotes('NF').includes('分数只算一半'));
    assert.ok(watch.describeEvent(event('finish', { mods: 'NF', map: M, rank: 'A' })).includes('NF 是不会失败'), '打完也带');
    for (const kind of ['combo', 'combo-break', 'break', 'fail', 'quit']) assert.ok(!watch.describeEvent(event(kind, { mods: 'HDHR', map: M, lostCombo: 300, mark: 500 })).includes('mod：'), `${kind}：只在开局和打完带`);
  }
  // HR 不变速：BPM 不说「算上」；CS 变了带原值；圈很小。
  assert.equal(watch.mapDetail({ bpm: 180, bpmMin: 170, bpmMax: 200, ar: 10, arOriginal: 9.4, cs: 5.2, csOriginal: 4, rate: 1 }, 'HR'), 'BPM 180（有变速，170–200），中等；AR 10（不开 mod 是 9.4），普通；CS 5.2（不开 mod 是 4），圈很小');
  assert.equal(watch.mapDetail({}, ''), '', '读不到就什么都不写');
  // 只在开局带上（用户：「改成开局说吧」）。
  const withDetail = { title: 'SPEED_MAP', version: '', stars: 6.36, maxCombo: 900, bpm: 150, bpmMin: 150, bpmMax: 150, ar: 9.4, arOriginal: 9.4, cs: 3.8, csOriginal: 3.8, rate: 1 };
  assert.ok(watch.describeEvent(event('start', { mods: '', map: withDetail })).includes('这张图：BPM 150，偏慢；AR 9.4，普通；CS 3.8。'));
  for (const kind of ['break', 'finish', 'fail', 'combo-break', 'acc-drop']) assert.ok(!watch.describeEvent(event(kind, { mods: '', map: withDetail, lostCombo: 300, new100: 6, new50: 0, accFrom: 99, seconds: 8, n100: 9 })).includes('BPM'), `${kind} 不带`);
  // 这是张什么图（2026-11-21）：玩家标签（官网）+ 从谱面看，开局带上；没有就不提
  const info = { tags: [{ name: 'skillset/jumps', count: 20 }, { name: 'tech/aim control', count: 9 }], profileText: '偏跳图：大跳 3 段，约占 20% 的时间' };
  const tagged = watch.describeEvent(event('start', { mods: '', map: withDetail }), { mapInfo: info });
  // 标签用中文叫法（core/tag-names.js），而且排在 BPM 这些数前面（2026-11-21 用户：开局应该优先报玩家标签的信息）
  assert.ok(tagged.includes('玩家在 osu! 官网给这张图打的标签（票多的在前）：跳图、aim control（方向和速度别扭）。') && tagged.includes('从谱面看：偏跳图：大跳 3 段'), tagged);
  assert.ok(tagged.indexOf('标签') < tagged.indexOf('BPM'), '标签在 BPM 前面');
  assert.ok(watch.describeEvent(event('start', { mods: '', map: withDetail }), { mapInfo: { tags: [{ name: 'brand/new tag', count: 5 }], profileText: '' } }).includes('brand/new tag'), '表里没有的原样给');
  assert.ok(watch.describeEvent(event('start', { mods: '', map: withDetail }), { mapInfo: { tags: [], profileText: '偏串图：串 9 段' } }).includes('从谱面看：偏串图') && !watch.describeEvent(event('start', { mods: '', map: withDetail }), { mapInfo: { tags: [], profileText: '偏串图' } }).includes('标签'), '没有标签就只说从谱面看的');
  assert.ok(!watch.describeEvent(event('start', { mods: '', map: withDetail })).includes('标签'), '还没准备好就不提');
  // 主要考什么（2026-11-21，tosu 算好的 aim / 手速星数）：aim ≥ 手速 × 1.4 偏 aim；手速比 aim 高偏手速；中间差不多；读不到不说
  // 2026-11-30：不报分项星数（「aim 3.9 星、手速 3.2 星」挨着总星数 7.74，她会说「手速才 3.2 星不难」），只给比较的结论
  assert.equal(watch.skillFeel({ starsAim: 3.6, starsSpeed: 2.2 }), '偏 aim（aim 那部分明显比手速难）');
  assert.equal(watch.skillFeel({ starsAim: 2.6, starsSpeed: 2.9 }), '偏手速（手速那部分比 aim 还难）');
  assert.equal(watch.skillFeel({ starsAim: 3.0, starsSpeed: 2.6 }), 'aim 和手速两样都要（差不多难）');
  assert.equal(watch.skillFeel({ starsAim: 3.6, starsSpeed: 2.2, sliderFactor: 0.82 }), '偏 aim（aim 那部分明显比手速难），滑条也占了不少难度');
  assert.ok(!/\d/.test(watch.skillFeel({ starsAim: 3.9, starsSpeed: 3.2 })), '一个数都不带');
  assert.equal(watch.skillFeel({}), '');
  const skilled = watch.describeEvent(event('start', { mods: '', map: { ...withDetail, starsAim: 3.6, starsSpeed: 2.2 } }));
  assert.ok(skilled.includes('主要考的：偏 aim') && skilled.indexOf('主要考的') < skilled.indexOf('BPM'), skilled);
  assert.ok(!watch.describeEvent(event('finish', { mods: '', map: { ...withDetail, starsAim: 3.6, starsSpeed: 2.2 }, rank: 'A' })).includes('主要考的'), '只在开局说');
  // tosu 的一帧里读得到这几样
  const tosuShape = normalizeSnapshot({ state: { number: 2 }, beatmap: { stats: { stars: { total: 6.7, aim: 3.61, speed: 2.24, reading: 1.1, sliderFactor: 0.973 } } }, play: { pp: { current: 100, fc: 250 } }, performance: { graph: { series: [{ name: 'aim', data: [1] }], xaxis: [0] } } });
  assert.deepEqual([tosuShape.map.starsAim, tosuShape.map.starsSpeed, tosuShape.map.starsReading, tosuShape.map.sliderFactor, tosuShape.play.ppFc, Boolean(tosuShape.graph)], [3.61, 2.24, 1.1, 0.973, 250, true]);
  assert.ok(!watch.describeEvent(event('finish', { mods: '', map: withDetail, rank: 'A' }), { mapInfo: info }).includes('标签'), '只在开局说');
  // 真机上 tosu 给的形状（2026-11-19 只读看过）。
  const realShape = normalizeSnapshot({ state: { number: 2 }, beatmap: { title: 'R', stats: { stars: { total: 6.36 }, maxCombo: 900, ar: { original: 9.4, converted: 9.4 }, cs: { original: 3.8, converted: 3.8 }, bpm: { realtime: 150, common: 150, min: 150, max: 150 } } }, play: { mods: { name: '', rate: 1 } } });
  assert.deepEqual([realShape.map.bpm, realShape.map.bpmMin, realShape.map.bpmMax, realShape.map.ar, realShape.map.arOriginal, realShape.map.cs, realShape.map.rate], [150, 150, 150, 9.4, 9.4, 3.8, 1]);
  // 后来加的三种。
  const drop = watch.describeEvent(event('acc-drop', { new100: 6, new50: 0, accFrom: 98.9, acc: 97.8, seconds: 8, n100: 14 }));
  assert.ok(drop.includes('8 秒里连着出了 6 个 100') && drop.includes('从 98.9% 掉到 97.8%') && drop.includes('一共 14 个 100'), drop);
  assert.ok(watch.describeEvent(event('acc-drop', { new100: 2, new50: 3, accFrom: 96, acc: 94, seconds: 6, n100: 20 })).includes('2 个 100、3 个 50'));
  const rest = watch.describeEvent(event('break', { pp: 142, n100: 14, n50: 1 }));
  assert.ok(rest.includes('休息段（打到 50%）') && rest.includes('到现在：pp 是 142（只算已经打过的部分，打完一般会更高）') && rest.includes('100 有 14 个') && rest.includes('50 有 1 个') && rest.includes('最长 486 连'), rest);
  assert.ok(!watch.describeEvent(event('break', { pp: 0, n100: 3, n50: 0 })).includes('pp'), '读不到 pp 就不提');
  assert.ok(watch.describeEvent(event('rank-down', { from: 2, to: 3, players: 8, names: ['RIVAL_B'] })).includes('刚被「RIVAL_B」超过了，按分数从第 2 掉到第 3（一共 8 个人）'));
  assert.ok(watch.describeEvent(event('rank-up', { from: 3, to: 1, players: 8, names: ['RIVAL_A', 'RIVAL_B'] })).includes('刚超过了「RIVAL_A」、「RIVAL_B」，按分数从第 3 升到第 1'));
  assert.ok(watch.describeEvent(event('rank-down', { from: 1, to: 2, players: 4, names: [] })).includes('被人超过了'), '说不出是谁也能说');
  assert.ok(!watch.describeEvent(event('finish', { rank: 'A', multi: false, place: null })).includes('多人房'));
  // 组队赛（2026-11-30）：只和对面比，说两队总分差；队友不当成「超过了谁」；个人赛写明是按分数排的
  {
    const team = { margin: -12000, mates: ['MATE'] };
    const up = watch.describeEvent(event('rank-up', { multi: true, from: 2, to: 1, players: 3, names: ['FOE'], byScore: true, team }));
    assert.ok(up.includes('组队赛') && up.includes('超过了对面的「FOE」') && up.includes('他这队总分落后对面 12000 分') && !up.includes('第 1') && !up.includes('MATE'), up);
    const down = watch.describeEvent(event('rank-down', { multi: true, from: 1, to: 2, players: 3, names: ['FOE'], byScore: true, team: { margin: 3000, mates: [] } }));
    assert.ok(down.includes('被对面的「FOE」超过了') && down.includes('领先对面 3000 分'), down);
    const fin = watch.describeEvent(event('finish', { rank: 'A', multi: true, place: { rank: 1, players: 3, byScore: true, team: { margin: 0, mates: ['MATE'] } } }));
    assert.ok(fin.includes('这是多人房的组队赛，他这队总分和对面打平（按分数算）') && !fin.includes('排第'), fin);
    const solo = watch.describeEvent(event('finish', { rank: 'A', multi: true, place: { rank: 1, players: 4, byScore: true, team: null } }));
    assert.ok(solo.includes('按分数他排第 1（一共 4 个人）'), solo);
  }
}

// ── 2. 假依赖 ────────────────────────────────────────────────────────────────
function harness({ config = {}, petVisible = true, withPet = true, counter = null, headsUp = null, memory = null } = {}) {
  const state = { clock: Date.parse('2026-11-19T20:00:00+08:00'), llmReady: true, reply: 'LINE', delayMs: 0, completeFails: false, onComplete: null, petVisible, tts: { bytes: Buffer.from('RIFF_FAKE_WAV'), durationMs: 1800 }, ttsDelayMs: 0, overlayFails: false };
  const calls = { complete: [], subtitles: [], synth: [], petSpeak: [], remember: [], sockets: [], logs: [], overlayStops: 0, sleeps: [] };
  const cfg = { ...DEFAULTS.watch, ...TEST_WATCH, enabled: true, output: 'subtitle', ...config };
  const service = watch.createOsuWatchService({
    config: () => ({ watch: cfg, rulers: DEFAULTS.rulers }),
    persona: { info: () => ({ name: 'ROLE', ownerName: 'OWNER_NAME', pronoun: '他', persona: 'PERSONA_TEXT' }) },
    llm: {
      ready: () => (state.llmReady ? { ok: true } : { ok: false, code: 'llm.no-key', error: '还没填模型的 API Key', hint: '在设置「模型」里填 Key。' }),
      complete: async (options) => {
        calls.complete.push(options);
        if (state.completeFails) throw Object.assign(new Error('MODEL_DOWN'), { code: 'llm.http', hint: 'HINT' });
        if (state.onComplete) await state.onComplete();
        state.clock += state.delayMs;
        return { text: typeof state.reply === 'function' ? state.reply(calls.complete.length) : state.reply, usage: { input: 100, output: 5 }, model: 'MODEL' };
      },
    },
    tts: {
      ready: () => (state.ttsReady === false ? { ok: false, code: 'tts.no-key', error: '还没填火山引擎的 App ID / Access Key', hint: '填上' } : { ok: true }),
      synthesize: async (text) => { calls.synth.push(text); state.clock += state.ttsDelayMs; if (state.tts instanceof Error) throw state.tts; return state.tts; },
    },
    overlay: {
      say: (line) => { if (state.overlayFails) throw Object.assign(new Error('窗口没了'), { code: 'overlay.failed', hint: '下一句会重开' }); calls.subtitles.push(line); return { ok: true }; },
      stop: () => { calls.overlayStops += 1; },
      status: () => ({ running: calls.subtitles.length > 0, lastError: null }),
    },
    pet: withPet ? { status: () => ({ enabled: true, visible: state.petVisible, lastError: state.petError ?? null }), speak: (o) => calls.petSpeak.push(o) } : null,
    counter,
    journal: { append: (entry) => { calls.remember.push(entry); return true; }, recent: () => memory ?? [{ at: Date.parse('2026-11-18T20:00:00+08:00'), text: 'MEMORY_TEXT' }] },
    log: (...args) => calls.logs.push(args.join(' ')),
    deps: {
      ...(headsUp ? { headsUp } : {}),
      // 「这是张什么图」换成假的：不去读真的谱面文件、不去问真的 tosu
      mapInfo: { onFrame: () => {}, get: () => state.mapInfo ?? null, status: () => ({ last: null }) },
      now: () => state.clock,
      // 等（游戏那句等直播间那句念完）：假时钟往前拨，不真等
      sleep: async (ms) => { calls.sleeps.push(ms); state.clock += ms; },
      connect: (url) => {
        const listeners = {};
        const socket = { url, closed: false, addEventListener: (type, fn) => { (listeners[type] ??= []).push(fn); }, close() { this.closed = true; }, fire: (type, payload = {}) => (listeners[type] ?? []).forEach((fn) => fn(payload)) };
        calls.sockets.push(socket);
        return socket;
      },
    },
  });
  return { state, calls, service, cfg };
}

{
  // 整条路：模型回「啊 998 断了」→ 字幕 / 气泡 / OBS 里是「啊 998 combo 断了」。
  fs.rmSync(PLAYS, { force: true });
  const { state, calls, service } = harness();
  // 开局：这是张什么图（假的 mapInfo 给的）带进给模型的话里
  state.mapInfo = { tags: [{ name: 'streams/cutstreams', count: 7 }], profileText: '偏串图：串 9 段' };
  // 开局那句太长（50 多个字）：在上限以内最后一个标点那里收住，不截在数字中间（2026-11-21 真机：「……不过有 240 …」）
  state.reply = '294 BPM 还带变速，快得有点离谱，7.97 星……不过有 240 BPM 的那段你上次打过，稳住慢慢来就行';
  const opened = await service.handleEvent(event('start', { at: state.clock }));
  assert.ok(calls.complete.at(-1).user.includes('断开的串') && calls.complete.at(-1).user.includes('从谱面看：偏串图'), calls.complete.at(-1).user);
  // 有玩家标签：规则要她先说这是张什么图，数最多顺带一个
  assert.ok(calls.complete.at(-1).system.includes('先说这是张什么图'), '有标签时的开局规则');
  assert.equal(opened.text, '294 BPM 还带变速，快得有点离谱，7.97 星……', opened.text);
  state.mapInfo = { tags: [], profileText: '偏串图' };
  state.clock += 100_000;
  await service.handleEvent(event('start', { at: state.clock, map: { title: 'NO_TAGS', version: 'X', stars: 4, maxCombo: 400 } }));
  assert.ok(!calls.complete.at(-1).system.includes('先说这是张什么图') && calls.complete.at(-1).system.includes('可以提一两个数'), '没有标签：照旧');
  state.mapInfo = null;
  state.clock += 100_000;
  state.reply = '啊 998 断了';
  const big = { title: 'SONG_TITLE', version: 'Insane', stars: 5, maxCombo: 1500 };
  const r = await service.handleEvent(event('combo-break', { at: state.clock, map: big, lostCombo: 998 }));
  assert.deepEqual(r, { said: true, text: '啊 998 combo 断了' });
  assert.equal(calls.subtitles.at(-1).text, '啊 998 combo 断了');
  fs.rmSync(PLAYS, { force: true });
}

{
  // 日志带上当时的游戏数据、耗时，没说的也写原因（2026-11-23 用户：「知道 ai 什么时候说的话和游戏数据有什么关系」）
  fs.rmSync(PLAYS, { force: true });
  const { state, calls, service } = harness({ config: { voice: true } });
  const map = { title: 'SONG_TITLE', version: 'Insane', stars: 4.83, maxCombo: 800, bpm: 180, ar: 9.3, cs: 4 };
  const logs = () => calls.logs.join('\n');
  const after = (prefix) => { const i = calls.logs.findIndex((l) => l.startsWith(prefix)); return i >= 0 ? calls.logs[i + 1] ?? '' : ''; };

  await service.handleEvent(event('start', { at: state.clock, map, timeMs: 900, progress: 0, n100: 0, n50: 0, miss: 0, peakCombo: 0, pp: 0 }));
  assert.ok(calls.logs.includes('[osu] 开局：SONG_TITLE [Insane] +HD｜4.83 星｜BPM 180｜AR 9.3｜CS 4｜800 combo'), logs());
  assert.ok(after('[osu] 说了（开局，念了）：LINE').startsWith('[osu]   当时：开局｜SONG_TITLE [Insane] +HD｜谱面 0:00（0%）'), logs());

  // 断连：事件在 0.5 秒前，模型 1.8 秒、语音 0.6 秒
  state.clock += 100_000;
  calls.logs.length = 0;
  state.delayMs = 1800;
  state.ttsDelayMs = 600;
  const broke = { at: state.clock - 500, map, lostCombo: 412, fcLost: true, timeMs: 102_400, progress: 0.63, n100: 18, n50: 1, miss: 2, combo: 0, peakCombo: 412, pp: 241.4 };
  assert.equal((await service.handleEvent(event('combo-break', broke))).said, true);
  const when = after('[osu] 说了（断连，念了）：LINE');
  for (const want of ['断了 412 combo，FC 没了', 'SONG_TITLE [Insane] +HD', '谱面 1:42（63%）', '97.42%', '连击 0（最高 412 / 800）', '100×18 50×1 miss×2', '241pp', '事件后 2.9 秒说出', '模型 MODEL 1.8 秒（输入 100 / 输出 5 token）', '语音 0.6 秒']) {
    assert.ok(when.includes(want), `「当时」缺「${want}」：${when}`);
  }

  // 马上又断：离上一句太近，不说，日志写原因和当时的数
  state.delayMs = 0;
  state.ttsDelayMs = 0;
  await service.handleEvent(event('combo-break', { ...broke, at: state.clock, lostCombo: 300, fcLost: false, timeMs: 110_000 }));
  assert.ok(calls.logs.some((l) => l.startsWith('[osu] 没说（断连）：离上一句太近｜断了 300 combo｜') && l.includes('谱面 1:50')), logs());

  // 写太久：过时丢掉，日志里说清楚（以前悄悄丢掉、日志里什么都没有）
  state.clock += 100_000;
  state.delayMs = 20_000;
  await service.handleEvent(event('combo-break', { ...broke, at: state.clock, lostCombo: 500, fcLost: false }));
  assert.ok(calls.logs.some((l) => l.startsWith('[osu] 没说成（断连）：写了 20.0 秒，超过 16 秒就过时了，丢掉：LINE')), logs());
  const dropped = after('[osu] 没说成（断连）：写了');
  assert.ok(dropped.includes('事件后 20.0 秒｜') && !dropped.includes('说出'), dropped);

  // 多人房名次：日志里不写别人的名字
  state.delayMs = 0;
  state.clock += 100_000;
  state.reply = '超过「RIVAL_A」了，RIVAL_A 慌了吧';
  await service.handleEvent(event('rank-up', { at: state.clock, map, from: 3, to: 1, players: 8, names: ['RIVAL_A'] }));
  assert.ok(calls.logs.some((l) => l.startsWith('[osu] 说了（超人，念了）：超过「对方」了，对方 慌了吧')), `她的话里提到的名字换成「对方」：${logs()}`);
  assert.ok(after('[osu] 说了（超人').includes('多人房第 3 → 第 1（8 人）'), logs());
  state.reply = 'LINE';
  // 念出来开着但没合成出来：「当时」里写原因，不写像是念了的时长
  state.clock += 100_000;
  state.tts = Object.assign(new Error('火山拒绝了密钥'), { code: 'tts.auth' });
  await service.handleEvent(event('break', { at: state.clock, map }));
  assert.ok(after('[osu] 说了（休息段）：LINE').includes('语音没念出来（火山拒绝了密钥（tts.auth），等了 0.0 秒）'), logs());
  state.tts = { bytes: Buffer.from('RIFF_FAKE_WAV'), durationMs: 1800 };
  // 一局结束、重开、回放
  state.clock += 100_000;
  await service.handleEvent(event('finish', { at: state.clock, map, rank: 'A', pp: 151, progress: 1, fullCombo: false, timeMs: 180_000 }));
  assert.ok(calls.logs.some((l) => l.startsWith('[osu] 一局结束：打完，评级 A｜SONG_TITLE [Insane] +HD｜谱面 3:00（100%）')), logs());
  await service.handleEvent(event('retry', { at: state.clock, map, retries: 2, before: { progress: 0.4, miss: 3 } }));
  assert.ok(calls.logs.includes('[osu] 重开：第 2 次重开（上一把打到 40%，miss×3）｜SONG_TITLE [Insane] +HD｜4.83 星｜BPM 180｜AR 9.3｜CS 4｜800 combo'), logs());
  await service.handleEvent(event('finish', { at: state.clock, map, replay: true, rank: 'S', progress: 1 }));
  assert.ok(calls.logs.some((l) => l.startsWith('[osu] 一局结束：打完，评级 S') && l.endsWith('｜回放 / 观战')), logs());
  assert.ok(!calls.logs.some((l) => l.startsWith('[osu] 没说（打完）') && l.includes('评级 S')), '回放不说话本来就该这样，不写「没说」');

  // 人设、小结、别人的名字都不进日志
  for (const secret of ['PERSONA_TEXT', 'MEMORY_TEXT', 'OWNER_NAME', 'RIVAL_A']) assert.ok(!logs().includes(secret), `日志里不该有 ${secret}`);
  fs.rmSync(PLAYS, { force: true });
}
{
  // 「她最近说的」（2026-11-27：「有的时候说怪话我没听清」）：每句存下来，带着当时的成绩；念过的能再听一遍；重开程序字还在、声音没了
  fs.rmSync(PLAYS, { force: true });
  const { state, calls, service } = harness({ config: { voice: true } });
  const map = { title: 'SONG_TITLE', version: 'Insane', stars: 4.83, maxCombo: 800 };
  state.reply = '「啊 412 断了」';
  await service.handleEvent(event('combo-break', { at: state.clock, map, lostCombo: 412, fcLost: true, timeMs: 102_400, progress: 0.63, n100: 3, n50: 0, miss: 1, combo: 0, peakCombo: 412, pp: 200 }));
  let said = service.status().said;
  assert.equal(said.length, 1);
  assert.equal(said[0].text, '啊 412 combo 断了');
  assert.equal(said[0].raw, '「啊 412 断了」', '整理过的带模型原话');
  assert.deepEqual([said[0].kind, said[0].voiced, said[0].canReplay, said[0].map, said[0].detail], ['combo-break', true, true, 'SONG_TITLE [Insane] +HD', '断了 412 combo，FC 没了']);
  assert.ok(said[0].stats.startsWith('谱面 1:42（63%）｜97.42%｜连击 0（最高 412 / 800）'), said[0].stats);
  // 「试一句」也算一句，标成试一句
  state.reply = 'TEST_LINE';
  await service.act({ action: 'test' });
  said = service.status().said;
  assert.deepEqual([said[0].text, said[0].test, said[0].detail, said[0].map], ['TEST_LINE', true, '用一把假成绩试的', ''], '新的在前');
  // 再听一遍：只出声（字幕窗口藏着放），不调模型、不算句数
  const before = { complete: calls.complete.length, today: service.status().today.said, shown: calls.subtitles.length };
  await service.act({ action: 'replay', id: said[1].id });
  assert.equal(calls.complete.length, before.complete);
  assert.equal(service.status().today.said, before.today);
  const replayed = calls.subtitles.at(-1);
  assert.equal(calls.subtitles.length, before.shown + 1);
  assert.deepEqual([replayed.text, replayed.hidden, String(replayed.audio)], ['啊 412 combo 断了', true, 'RIFF_FAKE_WAV']);
  await assert.rejects(service.act({ action: 'replay', id: 'nope' }), (error) => error.code === 'osu.replay-gone');
  // 清空成绩不动这个列表
  await service.act({ action: 'clear-plays' });
  assert.equal(service.status().said.length, 2);
  // 重开程序：字还在（存在 plays.json 里），声音没了
  const restarted = harness({ config: { voice: true } }).service.status();
  const again = restarted.said;
  assert.deepEqual(again.map((item) => [item.text, item.canReplay]), [['TEST_LINE', false], ['啊 412 combo 断了', false]]);
  // 总览气泡接着显示存下来的最后一句（复核发现：原来重开后气泡是空的）
  assert.deepEqual([restarted.lastComment?.text, restarted.lastComment?.test], ['TEST_LINE', true]);
  // 只留最近 20 句的声音
  for (let i = 0; i < 22; i += 1) { state.clock += 1000; state.reply = `L${i}`; await service.act({ action: 'test' }); }
  said = service.status().said;
  assert.equal(said.filter((item) => item.canReplay).length, 20);
  assert.equal(said.find((item) => item.text === 'L0').canReplay, false);
  // 清空
  await service.act({ action: 'clear-said' });
  assert.equal(service.status().said.length, 0);
  assert.equal(service.status().lastComment, null, '气泡也清掉');
  assert.equal(harness().service.status().said.length, 0, '清空也存下来了');
  fs.rmSync(PLAYS, { force: true });
}
{
  // 点「试一句」的时候正好打完一把：结束的那件事排着，试完马上接着说（复核发现：原来要等到下一件事才说）
  fs.rmSync(PLAYS, { force: true });
  const { state, calls, service } = harness();
  let fired = false;
  state.onComplete = async () => {
    if (fired) return;
    fired = true;
    const queued = await service.handleEvent(event('finish', { at: state.clock, rank: 'B', pp: 80, progress: 1 }));
    assert.equal(queued.reason, 'queued');
  };
  state.reply = (n) => (n === 1 ? 'TEST_LINE' : 'FINISH_LINE');
  await service.act({ action: 'test' });
  for (let i = 0; i < 20 && calls.subtitles.length < 2; i += 1) await tick();
  assert.deepEqual(calls.subtitles.map((s) => s.text), ['TEST_LINE', 'FINISH_LINE'], calls.logs.join('\n'));
  assert.ok(calls.logs.some((l) => l.startsWith('[osu] 说了（试一句）：TEST_LINE')), calls.logs.join('\n'));
  assert.ok(calls.logs.some((l) => l.startsWith('[osu] 排着（打完）：')), calls.logs.join('\n'));
  fs.rmSync(PLAYS, { force: true });
}

// ── 3. 开口和闭嘴 ────────────────────────────────────────────────────────────
{
  fs.rmSync(PLAYS, { force: true });
  const { state, calls, service } = harness();
  state.reply = '「ROLE：这把稳啊（笑）」\n第二行不要';
  const done = await service.handleEvent(event('finish', { at: state.clock, rank: 'A', pp: 151, progress: 1 }));
  assert.deepEqual(done, { said: true, text: '这把稳啊' }, '去掉引号、名字开头、括号里的动作，只留第一行');
  // 每一句都记进日志，整理过的带上模型原话（2026-11-22 用户：「有没有办法看别人桌宠说了什么」）
  assert.ok(calls.logs.some((l) => l.includes('[osu] 说了（打完）：这把稳啊') && l.includes('模型原话：「ROLE：这把稳啊（笑）」')), calls.logs.join(' | '));
  assert.equal(calls.subtitles.length, 1);
  const prompt = calls.complete[0];
  assert.ok(prompt.system.includes('ROLE') && prompt.system.includes('PERSONA_TEXT') && prompt.system.includes('MEMORY_TEXT') && prompt.system.includes('OWNER_NAME'), '人设、最近几场的小结、称呼都带上');
  assert.ok(prompt.system.includes('不超过 40 个字') && prompt.system.includes('不要念数据流水账'));
  // 提示词里有现在的时间，记忆标上「昨天」这种（代码算好），不是光一个日期（2026-11-30）
  assert.ok(/现在是 2026-11-19 \d\d:\d\d。/.test(prompt.system) && prompt.system.includes('- 昨天 ') && prompt.system.includes('不是现在这一场'), prompt.system.slice(0, 400));
  assert.ok(prompt.system.includes('SS 要 100% 准确率') && prompt.system.includes('别说「稳住就能 SS」') && prompt.system.includes('有 miss 最高 A'), '2026-11-30：SS 要 100% 准确率（她说过「99acc 稳住就能SS了」）');
  assert.ok(prompt.system.includes('银S / 银SS 就是开了 HD 或 FL 拿的 S / SS，和 S / SS 同一档') && !prompt.system.includes('银色的'), '银色评级不是另一档');
  assert.ok(prompt.system.includes('全连（FC）是从头到尾连击没断过') && prompt.system.includes('漏接几个滑条尾') && prompt.system.includes('miss 0 不等于全连') && !prompt.system.includes('一个都没漏'), '全连的说法（2026-11-30 用户定的）');
  assert.ok(prompt.system.includes('S 要没有 miss、300 占九成以上、50 不超过 1%') && prompt.system.includes('0 miss 不等于 S'), 'S 的条件（2026-11-30）');
  assert.ok(prompt.system.includes('stable 的评级看的是 300 占的比例，不是准确率（lazer 主要看准确率），别从准确率推评级') && prompt.system.includes('打的过程中给你的「按现在的判定是 X」、能不能 SS、全连还在不在，照着说'), '评级的规则（2026-11-30 用户）');
  assert.ok(prompt.system.includes('BPM 是谱面的节拍快慢，不等于连着点的速度'), 'BPM 不等于连点速度');
  assert.ok(prompt.system.includes('名次只按分数算，别自己断定谁赢了'), '多人房');
  // 每次都发的术语那一行只留通用的规矩（2026-11-30 复核：涨到了 888 个字）；RX / AP、SD / PF、组队赛、打到一半的 pp、HD / HT 由事件那句话自己说
  {
    const glossary = prompt.system.split('\n').find((line) => line.startsWith('- 不懂的术语别硬用'));
    assert.ok(glossary && Array.from(glossary).length < 520, `${glossary?.length}：${glossary}`);
    for (const gone of ['RX', 'SD / PF', '组队赛', '会更高', 'HT 是降难度']) assert.ok(!glossary.includes(gone), gone);
  }
  assert.ok(prompt.system.includes('照上面给的阿拉伯数字写') && prompt.system.includes('不要改写成汉字'), '真机：5.91 星被模型写成「五倍九」');
  assert.ok(prompt.system.includes('AR 10 以下是越低越难') && prompt.system.includes('AR 10 以上才是越高越难') && prompt.system.includes('EZ 这个 mod 名字叫「简单」，实际是增加难度的') && prompt.system.includes('别说成「降难度」') && prompt.system.includes('别拿星数说它简单'), '2026-11-20 用户纠正：EZ 是加难度的；AR 10 以下越低越难');
  assert.ok(prompt.user.includes('打完了《SONG_TITLE》') && prompt.user.includes('评级 A') && prompt.user.endsWith('对他说一句。'));
  assert.ok(prompt.system.includes('数字后面一定带上它是什么') && prompt.system.includes('要说「998 combo 断了」'), '2026-11-20 真机：「啊 998 断了」');
  const status = service.status();
  assert.deepEqual([status.today.said, status.today.llmCalls, status.today.tokens, status.lastComment.text, status.lastComment.kind, status.lastError], [1, 1, 105, '这把稳啊', 'finish', null]);
  assert.deepEqual([status.plays.length, status.plays[0].result, status.plays[0].rank, status.plays[0].title], [1, 'finish', 'A', 'SONG_TITLE']);
  assert.deepEqual(status.persona, { name: 'ROLE', ownerName: 'OWNER_NAME', pronoun: '他', personaChars: 'PERSONA_TEXT'.length });

  // 打的过程中：更短的字数要求；间隔内不再说；每首有上限。
  state.clock += 100_000;
  state.reply = (n) => `MID_${n}`;
  await service.handleEvent(event('start', { at: state.clock }));
  assert.equal(calls.subtitles.at(-1).text, 'MID_2');
  assert.ok(calls.complete.at(-1).system.includes('不超过 30 个字') && calls.complete.at(-1).system.includes('这一把刚开始') && calls.complete.at(-1).system.includes('- 这把稳啊'), '开局那句：点评这张图，而且知道自己刚说过什么');
  assert.deepEqual(await service.handleEvent(event('combo-break', { at: state.clock, lostCombo: 300 })), { said: false, reason: 'too-soon' });
  state.clock += 41_000;
  assert.equal((await service.handleEvent(event('combo-break', { at: state.clock, lostCombo: 300 }))).said, true);
  assert.ok(calls.complete.at(-1).system.includes('不超过 18 个字'), '打的过程中的话要短');
  state.clock += 41_000;
  assert.equal((await service.handleEvent(event('combo', { at: state.clock, mark: 500 }))).said, true);
  state.clock += 41_000;
  assert.equal((await service.handleEvent(event('combo-break', { at: state.clock, lostCombo: 400 }))).said, true, '开局那句不占每首的名额');
  state.clock += 1000;
  assert.deepEqual(await service.handleEvent(event('combo-break', { at: state.clock, lostCombo: 600 })), { said: false, reason: 'per-song-max' }, '一首歌的过程中最多三句');
  // 结束那一句不受间隔和每首上限的限制：上一句刚说完一秒就失败了也要说。
  state.clock += 1000;
  assert.equal((await service.handleEvent(event('fail', { at: state.clock }))).said, true);
  assert.equal(service.status().plays[0].result, 'fail');
  state.clock += 100_000;
  assert.equal((await service.handleEvent(event('start', { at: state.clock, map: { title: 'NEXT', version: 'Hard', stars: 3, maxCombo: 300 } }))).said, true);

  // 断连和连击关口要相对这张图够长才说。
  {
    state.clock += 100_000;
    const big = { title: 'LONG_MAP', version: 'Extra', stars: 7.37, maxCombo: 1569 };
    await service.handleEvent(event('start', { at: state.clock, map: big }));
    state.clock += 100_000;
    const before = calls.complete.length;
    for (const lost of [58, 77, 97, 110, 159]) assert.equal((await service.handleEvent(event('combo-break', { at: state.clock, map: big, lostCombo: lost }))).reason, 'combo-break-small', `${lost} / 1569`);
    for (const mark of [100, 200]) assert.equal((await service.handleEvent(event('combo', { at: state.clock, map: big, mark }))).reason, 'combo-mark-small', `${mark} / 1569`);
    assert.equal(calls.complete.length, before, '不值得说的不调模型');
    assert.equal((await service.handleEvent(event('combo-break', { at: state.clock, map: big, lostCombo: 325 }))).said, true, '325 / 1569 值得说');
    state.clock += 41_000;
    assert.equal((await service.handleEvent(event('combo', { at: state.clock, map: big, mark: 300 }))).said, true);
    state.clock += 100_000;
    const unknown = { title: 'NO_MAX', version: '', stars: 0, maxCombo: 0 };
    await service.handleEvent(event('start', { at: state.clock, map: unknown }));
    state.clock += 100_000;
    assert.equal((await service.handleEvent(event('combo-break', { at: state.clock, map: unknown, lostCombo: 40 }))).reason, 'combo-break-small');
    assert.equal((await service.handleEvent(event('combo-break', { at: state.clock, map: unknown, lostCombo: 60 }))).said, true);
  }

  // 不值得说的：重开只在第 3 / 6 / 10 … 次说；刚开打就退出不说；看回放不说。
  state.clock += 100_000;
  assert.equal((await service.handleEvent(event('retry', { at: state.clock, retries: 2, before: {} }))).reason, 'retry-not-marked');
  assert.equal((await service.handleEvent(event('retry', { at: state.clock, retries: 3, before: {} }))).said, true);
  state.clock += 100_000;
  const beforeQuit = service.status().plays.length;
  assert.equal((await service.handleEvent(event('quit', { at: state.clock, progress: 0.05 }))).reason, 'quit-early');
  assert.equal(service.status().plays.length, beforeQuit, '刚点开就退出的不进成绩');
  assert.equal((await service.handleEvent(event('quit', { at: state.clock, progress: 0.2 }))).reason, 'quit-early');
  assert.equal(service.status().plays.length, beforeQuit + 1, '打了一段再退出的记一笔，但不说话');
  assert.equal((await service.handleEvent(event('finish', { at: state.clock, replay: true }))).reason, 'replay');
  assert.equal(service.status().plays.length, beforeQuit + 1, '回放不进成绩');

  // 一场打完：只记一条小结。
  const said = calls.subtitles.length;
  service.start();
  service.stop();
  assert.equal(calls.remember.length, 1);
  assert.ok(calls.remember[0].text.includes('【看他打 osu】') && calls.remember[0].text.includes('打完 1 把') && calls.remember[0].text.includes('《SONG_TITLE》') && calls.remember[0].text.includes('准确率 97.42%'), calls.remember[0].text);
  assert.ok(!calls.remember[0].text.includes('这把稳啊'), '她说过的话不进小结');
  assert.ok(calls.remember[0].text.includes('（开了 HD，4.83 星）'), calls.remember[0].text);
  // 成绩和当天说了几句落盘了，换一个实例还在。
  const again = harness().service.status();
  assert.equal(again.plays.length, beforeQuit + 1);
  assert.equal(again.today.said, said);
}

{
  // 说了没人看见 / 听见：不调模型，状态里说清楚；成绩照记。
  fs.rmSync(PLAYS, { force: true });
  const { state, calls, service, cfg } = harness({ config: { output: 'bubble' }, petVisible: false });
  assert.deepEqual(await service.handleEvent(event('finish', { at: state.clock })), { said: false, reason: 'osu.pet-hidden' });
  assert.equal(calls.complete.length, 0, '说了也没人看见，不花这个钱');
  const hidden = service.status().lastError;
  assert.ok(hidden.error && hidden.hint.includes('显示角色'));
  assert.equal(service.status().plays.length, 1);
  // 没有桌面角色却选了气泡。
  const noPet = harness({ config: { output: 'bubble' }, withPet: false });
  assert.equal((await noPet.service.handleEvent(event('finish', { at: noPet.state.clock }))).reason, 'osu.pet-unavailable');
  assert.equal(noPet.calls.complete.length, 0);

  // 2026-11-20 用户：直播只用 OBS 那份、桌面角色藏着 → 原来一句都不说。现在 OBS 里的角色装好了就照说，气泡出在 OBS 里。
  {
    const said = [];
    const obsCounter = (installed, enabled = true) => ({ status: () => ({ enabled, installed }), say: (o) => { said.push(o); return true; }, react: () => true });
    const obs = harness({ config: { output: 'bubble' }, petVisible: false, counter: obsCounter(true) });
    obs.state.reply = 'OBS_LINE';
    assert.deepEqual(await obs.service.handleEvent(event('finish', { at: obs.state.clock })), { said: true, text: 'OBS_LINE' }, '桌面角色藏着、OBS 角色装好了：照说');
    assert.deepEqual(said.map((o) => o.text), ['OBS_LINE'], 'OBS 里的角色收到这句');
    assert.match(said[0].mouth, /^[012]+$/, 'OBS 也拿到口型轨');
    assert.deepEqual([obs.calls.petSpeak.length, obs.calls.subtitles.length], [0, 0], '藏着的桌面角色不张嘴；没开念出来也不出本地字幕');
    // 没有桌面角色这个对象也一样（只有 OBS）。
    const obsOnly = harness({ config: { output: 'bubble' }, withPet: false, counter: obsCounter(true) });
    assert.equal((await obsOnly.service.handleEvent(event('finish', { at: obsOnly.state.clock }))).said, true);
    // OBS 角色没装好 / 关了：和原来一样不说、不调模型。
    for (const c of [obsCounter(false), obsCounter(true, false)]) {
      const h = harness({ config: { output: 'bubble' }, petVisible: false, counter: c });
      assert.equal((await h.service.handleEvent(event('finish', { at: h.state.clock }))).reason, 'osu.pet-hidden');
      assert.equal(h.calls.complete.length, 0);
    }
    // counter.status 抛错：当没装好。
    const broken = harness({ config: { output: 'bubble' }, petVisible: false, counter: { status: () => { throw new Error('x'); }, say: () => true } });
    assert.equal((await broken.service.handleEvent(event('finish', { at: broken.state.clock }))).reason, 'osu.pet-hidden');
    // 两边都看不见但开了「念出来」：只出声（声音由透明的字幕窗口放，不显示字）。
    const voiceOnly = harness({ config: { output: 'bubble', voice: true }, petVisible: false });
    voiceOnly.state.reply = 'VOICE_ONLY';
    assert.equal((await voiceOnly.service.handleEvent(event('finish', { at: voiceOnly.state.clock }))).said, true);
    assert.deepEqual([voiceOnly.calls.subtitles.length, voiceOnly.calls.subtitles[0].hidden, voiceOnly.calls.subtitles[0].audio.toString(), voiceOnly.calls.petSpeak.length], [1, true, 'RIFF_FAKE_WAV', 0]);
    // 开了念出来但这句没合成出来、两边又都看不见：没人知道她说了什么，算没说（和「不出字」一样）。
    const lost = harness({ config: { output: 'bubble', voice: true }, petVisible: false });
    lost.state.tts = Object.assign(new Error('TTS_DOWN'), { code: 'tts.http' });
    assert.deepEqual(await lost.service.handleEvent(event('finish', { at: lost.state.clock })), { said: false, reason: 'no-voice' });
    assert.equal(lost.service.status().lastError.code, 'osu.voice-failed');
    assert.ok(lost.service.status().lastError.hint.includes('OBS 里的角色也没装好') && !lost.service.status().lastError.hint.includes('字照常显示'), lost.service.status().lastError.hint);
    assert.equal(lost.calls.subtitles.length, 0);
    // 同样没合成出来，但 OBS 角色装好了：字在 OBS 里出，算说了。
    const shownObs = harness({ config: { output: 'bubble', voice: true }, petVisible: false, counter: obsCounter(true) });
    shownObs.state.tts = Object.assign(new Error('TTS_DOWN'), { code: 'tts.http' });
    said.length = 0;
    assert.equal((await shownObs.service.handleEvent(event('finish', { at: shownObs.state.clock }))).said, true);
    assert.equal(said.length, 1);

    // 复核：桌面角色出不来是因为没有能用的皮肤：说真正的原因（skin.*），不说「藏着、点显示角色」。
    {
      const noSkin = harness({ config: { output: 'bubble' }, petVisible: false });
      noSkin.state.petError = { code: 'skin.none', error: '一套能用的皮肤都没有', hint: '放 art/crosspet/' };
      assert.equal((await noSkin.service.handleEvent(event('finish', { at: noSkin.state.clock }))).reason, 'skin.none');
      const err = noSkin.service.status().lastError;
      assert.ok(err.error.includes('桌面角色出不来') && err.error.includes('一套能用的皮肤都没有') && err.hint === '放 art/crosspet/', JSON.stringify(err));
      assert.equal(noSkin.calls.complete.length, 0);
    }

    // 复核 1：开了念出来但语音没配好（没填 Key）——念不出来，等于两边都没有：不调模型。
    const noKey = harness({ config: { output: 'bubble', voice: true }, petVisible: false });
    noKey.state.ttsReady = false;
    assert.equal((await noKey.service.handleEvent(event('finish', { at: noKey.state.clock }))).reason, 'osu.pet-hidden');
    assert.equal(noKey.calls.complete.length, 0, '念不出来又看不见，不花模型的钱');

    // 复核 2：刚启动还没找过 tosu（status 里 dir 是 null、installed 是 false）：先找一次再决定，开局那句不丢。
    {
      let located = false; let syncs = 0;
      const lazy = { status: () => ({ enabled: true, installed: located, dir: located ? 'D:/tosu/static/fatfish-osu' : null, lastError: null }), sync: async () => { syncs += 1; located = true; return { ok: true }; }, say: () => true, react: () => true };
      const h = harness({ config: { output: 'bubble' }, petVisible: false, counter: lazy });
      assert.equal((await h.service.handleEvent(event('finish', { at: h.state.clock }))).said, true);
      assert.equal(syncs, 1);
      // 找过了还是没装好（比如 tosu 没开）：不再每句都去找，照原规则不说。
      const never = { status: () => ({ enabled: true, installed: false, dir: 'D:/tosu/static/fatfish-osu', lastError: { code: 'osu.counter-no-tosu' } }), sync: async () => { syncs += 1; return { ok: false }; }, say: () => false };
      const h2 = harness({ config: { output: 'bubble' }, petVisible: false, counter: never });
      syncs = 0;
      assert.equal((await h2.service.handleEvent(event('finish', { at: h2.state.clock }))).reason, 'osu.pet-hidden');
      assert.equal(syncs, 0);
    }

    // 复核 2b：上一次因为「气泡没地方出」没说成，后来 OBS 角色装好了 / 桌面角色打开了：状态里不再挂着那个错。
    {
      let installed = false;
      const later = { status: () => ({ enabled: true, installed, dir: 'D:/x', lastError: null }), sync: async () => ({ ok: true }), say: () => true };
      const h = harness({ config: { output: 'bubble' }, petVisible: false, counter: later });
      await h.service.handleEvent(event('finish', { at: h.state.clock }));
      assert.equal(h.service.status().lastError.code, 'osu.pet-hidden');
      installed = true;
      assert.equal(h.service.status().lastError, null);
    }

    // 复核 3：OBS 角色装着但 state.json 写不进去：preflight 不把它算「看得见」；这一句写失败了也不算说了。
    {
      const failing = { status: () => ({ enabled: true, installed: true, dir: 'D:/x', lastError: { code: 'osu.counter-write', error: '写 state.json 失败：EPERM', hint: '检查 tosu 的 static 文件夹能不能写。' } }), say: () => false };
      const h = harness({ config: { output: 'bubble' }, petVisible: false, counter: failing });
      assert.equal((await h.service.handleEvent(event('finish', { at: h.state.clock }))).reason, 'osu.pet-hidden', '已经知道写不进去：不调模型');
      assert.equal(h.calls.complete.length, 0);
      // 之前一直好好的，这一句刚好写失败：不计数、错误码用 counter 的。
      let broken = false;
      const flaky = { status: () => ({ enabled: true, installed: true, dir: 'D:/x', lastError: broken ? { code: 'osu.counter-write', error: '写 state.json 失败：EPERM', hint: '检查' } : null }), say: () => { broken = true; return false; } };
      const h2 = harness({ config: { output: 'bubble' }, petVisible: false, counter: flaky });
      h2.state.reply = 'LOST_LINE';
      const saidBefore = h2.service.status().today.said;
      assert.deepEqual(await h2.service.handleEvent(event('finish', { at: h2.state.clock })), { said: false, reason: 'osu.counter-write' });
      const st = h2.service.status();
      // 没说成的那句不当「上一句」（气泡里可能是 plays.json 里存着的更早那句：重开后接着显示）
      assert.deepEqual([st.lastError.code, st.today.said, st.lastComment?.text === 'LOST_LINE'], ['osu.counter-write', saidBefore, false]);
      assert.ok(!st.said.some((item) => item.text === 'LOST_LINE'), '也不进「她最近说的」');
      // 桌面角色显示着时 OBS 写失败不影响这一句（桌面上出了）。
      const h3 = harness({ config: { output: 'bubble' }, petVisible: true, counter: { status: () => ({ enabled: true, installed: true, dir: 'D:/x', lastError: null }), say: () => false } });
      assert.equal((await h3.service.handleEvent(event('finish', { at: h3.state.clock }))).said, true);
    }
  }
  // 模型没配好：用模型自己的错误码，不调模型。
  cfg.output = 'subtitle'; state.llmReady = false; state.clock += 10_000;
  assert.equal((await service.handleEvent(event('finish', { at: state.clock }))).reason, 'llm.no-key');
  assert.ok(service.status().lastError.hint.includes('Key'));
  assert.equal(service.status().llm.code, 'llm.no-key');
  assert.equal(calls.complete.length, 0);
  // 模型报错：记下来，不抛；下一次照常。
  state.llmReady = true; state.completeFails = true; state.clock += 10_000;
  assert.equal((await service.handleEvent(event('finish', { at: state.clock }))).said, false);
  assert.deepEqual([service.status().lastError.code, service.status().lastError.error, service.status().lastError.hint], ['llm.http', 'MODEL_DOWN', 'HINT']);
  state.completeFails = false; state.clock += 10_000;
  assert.equal((await service.handleEvent(event('finish', { at: state.clock }))).said, true);
  assert.equal(service.status().lastError, null, '说成了就把上一次的错误清掉');
  // 模型回了空的：不出空字幕。
  state.reply = '  \n '; state.clock += 10_000;
  assert.deepEqual(await service.handleEvent(event('finish', { at: state.clock })), { said: false, reason: 'empty' });
  assert.equal(calls.subtitles.length, 1);
  // 字幕窗口出错：记下来（带下一步），不抛。
  state.reply = 'OK'; state.overlayFails = true; state.clock += 10_000;
  assert.equal((await service.handleEvent(event('finish', { at: state.clock }))).reason, 'overlay.failed');
  assert.ok(service.status().lastError.hint);
}

{
  // 关掉「打的过程中也说」：只在结束时说。每天的上限。
  fs.rmSync(PLAYS, { force: true });
  const { state, calls, service } = harness({ config: { midPlay: false, dailyLimit: 2 } });
  assert.equal((await service.handleEvent(event('start', { at: state.clock }))).reason, 'mid-play-off');
  assert.equal((await service.handleEvent(event('combo-break', { at: state.clock, lostCombo: 400 }))).reason, 'mid-play-off');
  assert.equal(calls.complete.length, 0);
  assert.equal((await service.handleEvent(event('finish', { at: state.clock }))).said, true);
  state.clock += 10_000;
  assert.equal((await service.handleEvent(event('finish', { at: state.clock }))).said, true);
  state.clock += 10_000;
  assert.equal((await service.handleEvent(event('finish', { at: state.clock }))).reason, 'daily-limit');
  assert.equal(calls.complete.length, 2);
  state.clock += 24 * 3600_000;
  assert.equal((await service.handleEvent(event('finish', { at: state.clock }))).said, true, '过了零点重新算');
}

{
  // 模型慢了：打图中的话过时就丢掉；结束那句照说。正在写上一句时，打图中的事不排队，结束的事排队。
  fs.rmSync(PLAYS, { force: true });
  const { state, calls, service } = harness();
  state.clock += 1000;
  service.handleFrame(frame({ state: 5 }));
  state.clock += 1000;
  state.delayMs = 12_000;
  const started = service.handleFrame(frame({ time: 0 }));
  assert.deepEqual(kinds(started), ['start']);
  await tick(20);
  assert.equal(calls.complete.length, 1);
  assert.equal(calls.subtitles.length, 0, '开打那句写了 12 秒才出来：不说了');
  assert.equal(service.status().today.said, 0, '没说出去的不算在当天的句数里');

  state.delayMs = 0;
  let release;
  state.onComplete = () => new Promise((resolve) => { release = resolve; });
  state.clock += 60_000;
  const first = service.handleEvent(event('combo', { at: state.clock, mark: 300 }));
  await tick(10);
  assert.deepEqual(await service.handleEvent(event('combo-break', { at: state.clock, lostCombo: 320 })), { said: false, reason: 'busy' });
  assert.deepEqual(await service.handleEvent(event('finish', { at: state.clock, rank: 'S' })), { said: false, reason: 'queued' });
  state.onComplete = null;
  state.reply = (n) => `LINE_${n}`;
  release();
  await first;
  await tick(30);
  assert.ok(calls.subtitles.some((line) => line.text === 'LINE_3'), '排着的结束那句说出来了');
  assert.ok(calls.complete.at(-1).user.includes('打完了'));
}

{
  // 断连那句还在写，他就重开了：那句是上一把的，写好也不说；第 3 次重开那句排着，接着说（2026-11-30）。
  fs.rmSync(PLAYS, { force: true });
  const { state, calls, service } = harness();
  state.reply = (n) => `LINE_${n}`;
  await service.handleEvent(event('start', { at: state.clock }));
  state.clock += 60_000;
  let release;
  state.onComplete = () => new Promise((resolve) => { release = resolve; });
  const broke = service.handleEvent(event('combo-break', { at: state.clock, lostCombo: 400 }));
  await tick(10);
  state.clock += 500;
  assert.deepEqual(await service.handleEvent(event('retry', { at: state.clock, retries: 3, before: { progress: 0.6, miss: 1 } })), { said: false, reason: 'queued' });
  state.onComplete = null;
  release();
  assert.equal((await broke).reason, 'stale', '上一把的断连那句不说了');
  await tick(30);
  assert.ok(calls.logs.some((l) => l.startsWith('[osu] 没说成（断连）：写好时这一把已经结束了')), calls.logs.join('\n'));
  assert.deepEqual(calls.subtitles.map((line) => line.text), ['LINE_1', 'LINE_3'], '重开那句说出来了');
  assert.ok(calls.complete.at(-1).user.includes('第 3 次重开'));

  // 正在说结束那句（失败画面上点重开：失败和重开同一帧来）：重开不排，失败那句已经在说这一把了。
  state.clock += 60_000;
  state.onComplete = () => new Promise((resolve) => { release = resolve; });
  const failed = service.handleEvent(event('fail', { at: state.clock }));
  await tick(10);
  assert.deepEqual(await service.handleEvent(event('retry', { at: state.clock, retries: 6, before: {} })), { said: false, reason: 'busy' });
  state.onComplete = null;
  release();
  assert.equal((await failed).said, true, '失败那句不受重开影响');
  await tick(30);
  assert.equal(calls.complete.length, 4);
}

{
  // 休息段：不占每首的名额、间隔短，但一首最多两次、话可以长一点；掉准度和名次变化按打图中的普通规矩走。
  fs.rmSync(PLAYS, { force: true });
  const { state, calls, service } = harness({ config: { perSongMax: 1 } });
  state.reply = (n) => `SAID_${n}`;
  await service.handleEvent(event('start', { at: state.clock }));
  state.clock += 41_000;
  assert.equal((await service.handleEvent(event('acc-drop', { at: state.clock, new100: 6, new50: 0, accFrom: 99, seconds: 8, n100: 9 }))).said, true);
  state.clock += 41_000;
  assert.equal((await service.handleEvent(event('acc-drop', { at: state.clock, new100: 6, new50: 0, accFrom: 99, seconds: 8, n100: 15 }))).reason, 'per-song-max');
  state.clock += 1000;
  assert.equal((await service.handleEvent(event('break', { at: state.clock, pp: 142, n100: 9, n50: 0 }))).said, true, '休息段不占名额');
  const prompt = calls.complete.at(-1);
  assert.ok(prompt.system.includes('不超过 30 个字') && prompt.system.includes('现在是休息段') && prompt.system.includes('可以报一两个数') && !prompt.system.includes('最多提一个数') && !prompt.system.includes('现在多少 pp'), '休息段的例子不再让她报打到一半的 pp');
  assert.ok(prompt.user.includes('到现在：pp 是 142') && prompt.user.includes('100 有 9 个'));
  state.clock += 5000;
  assert.equal((await service.handleEvent(event('break', { at: state.clock, pp: 150, n100: 9, n50: 0 }))).reason, 'too-soon');
  state.clock += 16_000;
  assert.equal((await service.handleEvent(event('break', { at: state.clock, pp: 160, n100: 10, n50: 0 }))).said, true);
  state.clock += 60_000;
  assert.equal((await service.handleEvent(event('break', { at: state.clock, pp: 170, n100: 11, n50: 0 }))).reason, 'break-max', '一首最多两次');
  const quiet = harness({ config: { midPlay: false } });
  for (const kind of ['acc-drop', 'break', 'rank-up', 'rank-down']) assert.equal((await quiet.service.handleEvent(event(kind, { at: quiet.state.clock, names: [], new100: 6 }))).reason, 'mid-play-off', kind);
}

{
  // 滑条断：全连没了的那一断不看比例；普通的照旧拦，并且记下为什么（用户：「我 sliderbreak 之后她没反应」）。
  fs.rmSync(PLAYS, { force: true });
  const { state, calls, service } = harness();
  const map = { title: 'FC_MAP', version: 'Insane', stars: 5.58, maxCombo: 732 };
  await service.handleEvent(event('start', { at: state.clock, map }));
  state.clock += 41_000;
  assert.equal((await service.handleEvent(event('combo-break', { at: state.clock, map, lostCombo: 80, sliderBreak: true, fcLost: true }))).said, true);
  assert.ok(calls.complete.at(-1).user.includes('断在了滑条上'));
  state.clock += 1000;
  assert.equal((await service.handleEvent(event('combo-break', { at: state.clock, map, lostCombo: 400, sliderBreak: true, fcLost: false }))).reason, 'too-soon');
  state.clock += 41_000;
  assert.equal((await service.handleEvent(event('combo-break', { at: state.clock, map, lostCombo: 80, sliderBreak: true, fcLost: false }))).reason, 'combo-break-small');
  const skipped = service.status().skipped;
  assert.deepEqual(skipped.map((item) => item.reason), ['combo-break-small', 'too-soon'], '最新在前');
  assert.ok(skipped[0].why.includes('15%') && skipped[0].lostCombo === 80 && skipped[0].maxCombo === 732 && skipped[0].sliderBreak === true);
  await service.handleEvent(event('finish', { at: state.clock, replay: true }));
  await service.handleEvent(event('quit', { at: state.clock, progress: 0.05 }));
  assert.equal(service.status().skipped.length, 2, '回放、刚开打就退出不记');
  for (let i = 0; i < 20; i += 1) { state.clock += 1000; await service.handleEvent(event('combo-break', { at: state.clock, map, lostCombo: 60, fcLost: false })); }
  assert.equal(service.status().skipped.length, 12, '只留最近 12 条');
}

{
  // 开局那一句：每张图都说、带 BPM/AR/CS；6 秒内不说；同一张图十分钟内不再点评；没说成的不算点评过。
  fs.rmSync(PLAYS, { force: true });
  const { state, calls, service } = harness();
  const mapA = { title: 'OPEN_A', version: 'Insane', stars: 6.36, maxCombo: 900, bpm: 150, bpmMin: 150, bpmMax: 150, ar: 9.4, arOriginal: 9.4, cs: 3.8, csOriginal: 3.8, rate: 1 };
  const mapB = { ...mapA, title: 'OPEN_B', bpm: 240, bpmMin: 240, bpmMax: 240 };
  assert.equal((await service.handleEvent(event('start', { at: state.clock, map: mapA }))).said, true);
  assert.ok(calls.complete.at(-1).user.includes('这张图：BPM 150，偏慢；AR 9.4，普通'));
  state.clock += 60_000;
  await service.handleEvent(event('finish', { at: state.clock, map: mapA }));
  state.clock += 7000;
  assert.equal((await service.handleEvent(event('start', { at: state.clock, map: mapB }))).said, true, '上一句才过 7 秒也说');
  state.clock += 2000;
  assert.equal((await service.handleEvent(event('start', { at: state.clock, map: { ...mapA, title: 'OPEN_C' } }))).reason, 'too-soon');
  state.clock += 30_000;
  assert.equal((await service.handleEvent(event('start', { at: state.clock, map: mapB }))).reason, 'start-same-map');
  assert.ok(service.status().skipped[0].why.includes('十分钟内已经开局点评过'));
  state.clock += 10 * 60_000;
  assert.equal((await service.handleEvent(event('start', { at: state.clock, map: mapB }))).said, true);
  state.completeFails = true; state.clock += 10_000;
  assert.equal((await service.handleEvent(event('start', { at: state.clock, map: { ...mapA, title: 'OPEN_D' } }))).said, false);
  state.completeFails = false; state.clock += 10_000;
  assert.equal((await service.handleEvent(event('start', { at: state.clock, map: { ...mapA, title: 'OPEN_D' } }))).said, true);
}

{
  // 一场的小结（之后每次开口都会带上）：只说「星数最高」，不说「最难」——星数算上了 mod，而 EZ 会把星数算低、实际却更难。
  // 开着 EZ 打完的另记一笔，免得因为星数低被盖掉。
  fs.rmSync(PLAYS, { force: true });
  const same = { title: 'SAME', version: 'Insane', maxCombo: 800 };
  const { state, calls, service } = harness();
  await service.handleEvent(event('finish', { at: state.clock, mods: '', map: { ...same, stars: 5.2 }, rank: 'A' }));
  state.clock += 10_000;
  await service.handleEvent(event('finish', { at: state.clock, mods: 'EZ', map: { ...same, stars: 3.9 }, rank: 'B' }));
  service.start();
  service.stop();
  const text = calls.remember[0].text;
  assert.ok(text.includes('星数最高的一把是《SAME》 [Insane]（5.2 星）') && !text.includes('最难'), text);
  assert.ok(text.includes('还开着 EZ 打完了《SAME》 [Insane]（开了 EZ，算上 mod 是 3.9 星；EZ 是增加难度的 mod，别拿星数说它简单）。'), text);
  // 只打完了开 EZ 的那把：它就是星数最高的，同样带说明，不重复记两遍。
  fs.rmSync(PLAYS, { force: true });
  const only = harness();
  await only.service.handleEvent(event('finish', { at: only.state.clock, mods: 'HDEZ', map: { ...same, stars: 3.9 }, rank: 'B' }));
  only.service.start();
  only.service.stop();
  const onlyText = only.calls.remember[0].text;
  assert.ok(onlyText.includes('星数最高的一把是《SAME》 [Insane]（开了 HDEZ，算上 mod 是 3.9 星；EZ 是增加难度的 mod，别拿星数说它简单）') && !onlyText.includes('还开着 EZ'), onlyText);
  // 没开 EZ 的一场：不带任何 EZ 的话。
  fs.rmSync(PLAYS, { force: true });
  const plain = harness();
  await plain.service.handleEvent(event('finish', { at: plain.state.clock, mods: 'HD', rank: 'A' }));
  plain.service.start();
  plain.service.stop();
  assert.ok(!plain.calls.remember[0].text.includes('EZ'), plain.calls.remember[0].text);
}

// 一场的小结：几把成绩回放进去，返回存下的那条（没存就是 ''）
async function summaryOf(plays) {
  fs.rmSync(PLAYS, { force: true });
  const h = harness();
  for (const extra of plays) {
    await h.service.handleEvent(event('finish', { at: h.state.clock, progress: 1, ...extra }));
    h.state.clock += 60_000;
  }
  h.service.start();
  h.service.stop();
  return h.calls.remember[0]?.text ?? '';
}
{
  // 小结里的评级翻成 SS / 银SS / 银S，不留 SH / XH；没 miss 但连击断了不能只写「miss 0 个」（2026-11-30，真 plays.json 里 Heartbit 那把）
  const silver = await summaryOf([{ rank: 'SH', miss: 0, fullCombo: false, sliderBreaks: 2, peakCombo: 700 }]);
  assert.ok(silver.includes('：银S，') && !/SH|XH/.test(silver), silver);
  assert.ok(silver.includes('没有 miss，但滑条断了 2 次，不是全连') && !silver.includes('miss 0 个'), silver);
  const ss = await summaryOf([{ rank: 'XH', miss: 0, fullCombo: true, peakCombo: 800 }]);
  assert.ok(ss.includes('：银SS，') && ss.includes('，全连。'), ss);
  // 漏了滑条尾、连击没断：也是全连（用户：不是只有满连击才算）
  const tails = await summaryOf([{ rank: 'S', miss: 0, fullCombo: true, peakCombo: 790 }]);
  assert.ok(tails.includes('全连（漏了几个滑条尾，也算全连）'), tails);
}
{
  // 小结不能只记星数最高的那把（2026-11-30，真 11-22 那场只记了 Re:make 的 B、24 个 miss，98% 的 Heartbit 没记）：
  // 先记打得最好的（pp 最高），星数最高的另记一句；别的全连、差一点打完的失败也提一句。
  const map = (title, stars) => ({ title, version: 'V', stars, maxCombo: 1000 });
  const text = await summaryOf([
    { map: map('REMAKE', 8.04), mods: 'DT', rank: 'B', acc: 90.68, miss: 24, pp: 114 },
    { map: map('HEARTBIT', 5.8), mods: 'HD', rank: 'SH', acc: 98.28, miss: 0, pp: 211, fullCombo: true, peakCombo: 1000 },
    { map: map('GARAKUTA', 6.77), mods: '', rank: 'A', acc: 95.45, miss: 2, pp: 190 },
    { map: map('EASY_FC', 4.1), mods: '', rank: 'S', acc: 97, miss: 0, pp: 90, fullCombo: true, peakCombo: 1000 },
    { kind: 'fail', map: map('NEAR', 6.62), mods: '', miss: 17, progress: 0.98 },
  ]);
  assert.ok(text.includes('打完 4 把，失败 1 把。'), text);
  assert.ok(text.includes('打得最好的一把（pp 最高）是《HEARTBIT》 [V]（开了 HD，5.8 星）：银S，准确率 98.28%，全连，211pp。'), text);
  assert.ok(text.includes('星数最高的一把是《REMAKE》 [V]（开了 DT，算上 mod 是 8.04 星）：B，miss 24 个。'), text);
  assert.ok(text.includes('还全连了《EASY_FC》 [V]。') && text.includes('《NEAR》 [V]打到 98% 失败了，差一点打完。'), text);
  assert.ok(!text.includes('GARAKUTA') && text.length < 300, text);
  // RX / AP 打完的不当「打得最好 / 星数最高」，另起一句标明不算数（2026-11-30，真 summaries.json 里 RX 10.7 星成了星数最高）
  const rx = await summaryOf([
    { map: map('KATAGIRI', 10.7), mods: 'RX', rank: 'B', acc: 84.14, miss: 151, pp: 612 },
    { map: map('AQUARION', 7.97), mods: 'HDRX', rank: 'S', acc: 99.07, miss: 0, pp: 480, fullCombo: true, peakCombo: 1000 },
    { map: map('NORMAL', 6.1), mods: '', rank: 'A', acc: 96, miss: 3, pp: 150 },
  ]);
  assert.ok(rx.includes('打得最好、也是星数最高的一把是《NORMAL》'), rx);
  assert.ok(rx.includes('另外开着 RX 打完了《KATAGIRI》 [V] 等 2 把（RX 是辅助 mod，星数和成绩都不算数）。') && !rx.includes('还全连了'), rx);
  const onlyRx = await summaryOf([{ map: map('KATAGIRI', 10.7), mods: 'RX', rank: 'B', acc: 84.14, miss: 151, pp: 612 }]);
  assert.ok(!onlyRx.includes('最高') && !onlyRx.includes('最好') && onlyRx.includes('只开着 RX 打完了《KATAGIRI》'), onlyRx);
}
{
  // 记忆标上今天 / N 天前；存着的旧小结里的「这一场」改成「那一场」，开头的【看他打 osu】去掉；新存的也不写「这一场」（2026-11-30）
  fs.rmSync(PLAYS, { force: true });
  const clock = Date.parse('2026-11-19T20:00:00+08:00');
  const { state, calls, service } = harness({ memory: [
    { at: clock - 3 * 86_400_000, text: '【看他打 osu】这一场看他打了 56 把，打完 12 把。OLD_ONE' },
    { at: clock - 2 * 3_600_000, text: '【看他打 osu】这一场看他打了 7 把，打完 2 把。TODAY_ONE' },
  ] });
  await service.handleEvent(event('finish', { at: state.clock, rank: 'A', progress: 1 }));
  const system = calls.complete[0].system;
  assert.ok(system.includes('- 3 天前（11-16）：那一场看他打了 56 把，打完 12 把。OLD_ONE'), system);
  assert.ok(/- 今天 \d\d:\d\d：那一场看他打了 7 把/.test(system) && !system.includes('这一场看') && !system.includes('【看他打 osu】'), system);
  assert.ok((await summaryOf([{ rank: 'A' }])).includes('那一场看他打了 1 把'));
}
{
  // 重开最多的那张带上难度和结果（2026-11-30，真 11-22 那场：[Extreme] 重开 9 次没过，打过的是 [Expert]）
  const koi = (version, stars) => ({ title: 'KOI', version, stars, maxCombo: 550 });
  const text = await summaryOf([
    { map: koi('Expert', 7.42), mods: 'DT', rank: 'B', acc: 88.59, miss: 11, pp: 151 },
    { kind: 'fail', map: koi('Extreme', 8.27), mods: 'DT', miss: 8, progress: 0.12, retries: 9 },
  ]);
  assert.ok(text.includes('《KOI》 [Extreme]（开了 DT，算上 mod 是 8.27 星）重开了 9 次，这个难度没打过（最远打到 12%）；同一首歌的 [Expert] 打过了。'), text);
  const won = await summaryOf([{ map: koi('Extreme', 8.27), mods: 'DT', rank: 'A', retries: 6 }]);
  assert.ok(won.includes('[Extreme]（开了 DT，算上 mod 是 8.27 星）重开了 6 次，这个难度最后打过了（A）。'), won);
}
{
  // 小结有字数预算（2026-11-30 复核：长歌名的一场能超过 journal 的 600 字，截在半句上）：开头和打得最好的那句留着，放不下的整句不要
  const long = (tag, stars) => ({ title: `${tag} ${'LONG_TITLE_'.repeat(5)}`, version: `${tag} ${'DIFF_'.repeat(6)}`, stars, maxCombo: 1000 });
  const text = await summaryOf([
    { map: long('BEST', 5.8), mods: 'HD', rank: 'SH', acc: 98.28, miss: 0, pp: 211 },
    { map: long('TOP', 8.04), mods: 'DT', rank: 'B', acc: 90.68, miss: 24, pp: 114 },
    { map: long('FC1', 4.1), rank: 'S', acc: 97, miss: 0, pp: 90, fullCombo: true, peakCombo: 1000 },
    { map: long('FC2', 4.0), rank: 'S', acc: 97, miss: 0, pp: 80, fullCombo: true, peakCombo: 1000 },
    { map: long('EZ', 3.9), mods: 'EZ', rank: 'A', acc: 95, miss: 1, pp: 70 },
    { map: long('RX', 9.9), mods: 'RX', rank: 'B', acc: 85, miss: 9, pp: 0 },
    { kind: 'fail', map: long('NEAR', 6.6), miss: 17, progress: 0.98 },
    { kind: 'fail', map: long('STUCK', 7.0), miss: 3, progress: 0.3, retries: 8 },
  ]);
  assert.ok(Array.from(text).length <= 450, `${Array.from(text).length}：${text}`);
  assert.ok(text.startsWith('【看他打 osu】那一场看他打了 8 把') && text.includes('打得最好的一把（pp 最高）是《BEST') && text.endsWith('。'), text);
}
{
  // 提示词里的记忆超了从最早的整条去掉，最新那条留全（2026-11-30 复核：原来 slice(0, 1400) 截掉的是最新那条）
  const clock = Date.parse('2026-11-19T20:00:00+08:00');
  const entry = (tag, days) => ({ at: clock - days * 86_400_000, text: `${tag}${'很长的小结'.repeat(110)}${tag}_END` });
  const { state, calls, service } = harness({ memory: [entry('OLD', 3), entry('MID', 2), entry('NEW', 1)] });
  await service.handleEvent(event('finish', { at: state.clock, rank: 'A', progress: 1 }));
  const system = calls.complete[0].system;
  assert.ok(system.includes('NEW_END') && system.includes('MID_END') && !system.includes('OLD'), system.slice(0, 300));
}

// ── 4. 字幕 / 气泡 / 只念，和语音 ─────────────────────────────────────────────
{
  // 字幕：按字数算停留时间；没开「念出来」不合成；桌面角色显示着就跟着张嘴（不冒气泡）。
  fs.rmSync(PLAYS, { force: true });
  const { state, calls, service } = harness();
  state.reply = '这把稳啊';
  await service.handleEvent(event('finish', { at: state.clock }));
  assert.deepEqual([calls.subtitles[0].text, calls.subtitles[0].audio, calls.subtitles[0].ms, calls.subtitles[0].hidden], ['这把稳啊', null, 2600, false], '没有语音：按字数算，最短 2.6 秒');
  assert.equal(calls.synth.length, 0);
  assert.deepEqual(calls.petSpeak.map(({ mouth, ...rest }) => rest), [{ text: '这把稳啊', durationMs: 1200, bubble: false }], '没声音时按字数算张嘴时长（最短 1.2 秒）');
  // 口型轨：没声音时按字假装说，1.2 秒 = 20 档（2026-11-21 说话时动嘴）。
  assert.match(calls.petSpeak[0].mouth, /^[012]{20}$/);
  assert.ok(calls.petSpeak[0].mouth.includes('2'));
  state.clock += 10_000;
  state.reply = '字'.repeat(40);
  await service.handleEvent(event('finish', { at: state.clock }));
  assert.equal(calls.subtitles.at(-1).ms, 7000, '字多也不会一直挂着');
  // 桌面角色藏着：不发张嘴。
  state.petVisible = false; state.clock += 10_000;
  await service.handleEvent(event('finish', { at: state.clock }));
  assert.equal(calls.petSpeak.length, 2);
}
{
  // 念出来：字幕带着声音一起出；停留时间跟着音频长度；张嘴按声音长度。
  fs.rmSync(PLAYS, { force: true });
  const { state, calls, service, cfg } = harness({ config: { voice: true } });
  state.reply = 'VOICE_LINE';
  await service.handleEvent(event('finish', { at: state.clock }));
  assert.deepEqual(calls.synth, ['VOICE_LINE']);
  assert.equal(calls.subtitles[0].audio.toString(), 'RIFF_FAKE_WAV', '音频字节交给字幕窗口去放');
  assert.equal(calls.subtitles[0].ms, 3800, '音频 1.8 秒 + 2 秒余量');
  assert.equal(calls.petSpeak[0].durationMs, 1800);
  assert.equal(service.status().lastComment.voiced, true);
  // 合成出来了但不知道多长：给一个够长的保险时长。
  state.tts = { bytes: Buffer.from('X'), durationMs: 0 }; state.clock += 10_000;
  await service.handleEvent(event('finish', { at: state.clock }));
  assert.equal(calls.subtitles.at(-1).ms, 15_000);
  // 合成失败：字幕照出，只是没声音；原因写在状态里（带 code）。下一次成功就清掉。
  for (const [tts, wanted] of [[Object.assign(new Error('火山拒绝了密钥'), { code: 'tts.auth' }), 'tts.auth'], [new Error('TTS_CRASH'), 'TTS_CRASH'], [{ bytes: Buffer.alloc(0), durationMs: 5 }, '空的']]) {
    state.tts = tts; state.clock += 10_000;
    const count = calls.subtitles.length;
    assert.equal((await service.handleEvent(event('finish', { at: state.clock }))).said, true);
    assert.equal(calls.subtitles.length, count + 1);
    assert.equal(calls.subtitles.at(-1).audio, null);
    const failure = service.status().voice.lastError;
    assert.equal(failure.code, 'osu.voice-failed');
    assert.ok(failure.error.includes(wanted) && failure.hint.includes('语音'), JSON.stringify(failure));
  }
  state.tts = { bytes: Buffer.from('RIFF_FAKE_WAV'), durationMs: 900 }; state.clock += 10_000;
  await service.handleEvent(event('finish', { at: state.clock }));
  assert.equal(service.status().voice.lastError, null);
  // 打图中的话：要等语音合成，所以比只出字多给几秒；再慢就丢掉。
  state.clock += 100_000;
  state.delayMs = 5000; state.ttsDelayMs = 7000;
  assert.equal((await service.handleEvent(event('start', { at: state.clock }))).said, true, '模型 5 秒 + 语音 7 秒 = 12 秒：念出来时还在 16 秒以内');
  state.clock += 100_000;
  state.ttsDelayMs = 13_000;
  assert.equal((await service.handleEvent(event('combo-break', { at: state.clock, lostCombo: 400 }))).reason, 'stale');
  state.delayMs = 0; state.ttsDelayMs = 0;
  // 气泡 + 念出来：角色头顶冒气泡，声音由字幕窗口放（不出字）。
  cfg.output = 'bubble'; state.clock += 100_000;
  await service.handleEvent(event('finish', { at: state.clock }));
  assert.deepEqual([calls.petSpeak.at(-1).bubble, calls.subtitles.at(-1).hidden, Boolean(calls.subtitles.at(-1).audio)], [true, true, true]);
  // 气泡、不念：不用字幕窗口。
  cfg.voice = false; state.clock += 10_000;
  const shown = calls.subtitles.length;
  const synthCount = calls.synth.length;
  await service.handleEvent(event('finish', { at: state.clock }));
  assert.deepEqual([calls.subtitles.length, calls.synth.length, calls.petSpeak.at(-1).bubble], [shown, synthCount, true]);
  // 关掉功能、停服务：字幕窗口收掉。
  service.start();
  cfg.enabled = false;
  const stopsBefore = calls.overlayStops;
  service.sync();
  assert.ok(calls.overlayStops > stopsBefore);
  // 关着时之后的每 5 秒同步不再收（不然「让她说一句试试」念到一半会被掐断）。
  const stopsAfter = calls.overlayStops;
  service.sync();
  service.sync();
  assert.equal(calls.overlayStops, stopsAfter);
  service.stop();
}
{
  // 不显示字幕（用户：「往字幕选项里再加个没字幕的选项」）：只念出来，屏幕上不出字。
  fs.rmSync(PLAYS, { force: true });
  const { state, calls, service, cfg } = harness({ config: { output: 'none', voice: true } });
  state.reply = 'QUIET_LINE';
  assert.deepEqual(await service.handleEvent(event('finish', { at: state.clock })), { said: true, text: 'QUIET_LINE' });
  assert.deepEqual([calls.subtitles.length, calls.subtitles[0].hidden, calls.subtitles[0].audio.toString()], [1, true, 'RIFF_FAKE_WAV'], '声音还是交给那个窗口放，但不出字');
  assert.equal(calls.petSpeak[0].bubble, false, '角色显示着照样张嘴，不冒气泡');
  // 合成失败：没字幕又没声音，这句算没说，原因写清楚。
  state.tts = new Error('TTS_OFF'); state.clock += 10_000;
  const shown = calls.subtitles.length;
  assert.deepEqual(await service.handleEvent(event('finish', { at: state.clock })), { said: false, reason: 'no-voice' });
  assert.equal(calls.subtitles.length, shown);
  assert.equal(service.status().lastError.code, 'osu.voice-failed');
  assert.ok(service.status().lastError.hint.includes('不显示字幕'));
  // 关着「念出来」：不调模型，告诉你开「念出来」或改回字幕。
  state.tts = { bytes: Buffer.from('W'), durationMs: 1000 };
  cfg.voice = false; state.clock += 10_000;
  const asked = calls.complete.length;
  assert.equal((await service.handleEvent(event('finish', { at: state.clock }))).reason, 'osu.no-output');
  assert.equal(calls.complete.length, asked);
  const failure = service.status().lastError;
  assert.ok(failure.error && failure.hint.includes('念出来') && failure.hint.includes('字幕'), JSON.stringify(failure));
}
{
  // OBS counter：每说成一句同步一次（不管本地用哪种输出）；连上 tosu 时装一次。
  fs.rmSync(PLAYS, { force: true });
  const counterCalls = { say: [], sync: [] };
  const counter = { say: (o) => { counterCalls.say.push(o); return true; }, sync: async (o) => { counterCalls.sync.push(o); return { ok: true }; }, status: () => ({ installed: true }) };
  const { state, calls, service } = harness({ counter });
  state.reply = 'OBS_LINE';
  await service.handleEvent(event('finish', { at: state.clock }));
  assert.deepEqual(counterCalls.say.map(({ mouth, ...rest }) => rest), [{ text: 'OBS_LINE', durationMs: 1840 }], '8 个字 × 230 毫秒');
  service.start();
  calls.sockets[0].fire('open');
  await tick(5);
  assert.deepEqual(counterCalls.sync, [{ force: false }]);
  const synced = await service.act({ action: 'counter-sync' });
  assert.deepEqual([counterCalls.sync.at(-1), synced.counterSynced.ok], [{ force: true }, true]);
  service.stop();
  // counter 装不上：act 报错带 code / hint。
  const broken = harness({ counter: { ...counter, sync: async () => ({ ok: false, code: 'osu.counter-no-tosu', error: '没找到正在运行的 tosu', hint: '先打开 tosu.exe' }) } });
  await assert.rejects(broken.service.act({ action: 'counter-sync' }), (error) => error.code === 'osu.counter-no-tosu' && Boolean(error.hint));
}

// ── 5. 和 tosu 的连接 ────────────────────────────────────────────────────────
{
  fs.rmSync(PLAYS, { force: true });
  const { state, calls, service } = harness();
  assert.equal(service.status().tosu.connected, false);
  service.start();
  assert.equal(calls.sockets.length, 1);
  assert.equal(calls.sockets[0].url, 'ws://127.0.0.1:24050/websocket/v2');
  assert.equal(service.status().tosu.connected, false, '还没握上手');
  calls.sockets[0].fire('open');
  assert.deepEqual([service.status().tosu.connected, service.status().tosu.error, service.status().playing], [true, null, null]);
  state.clock += 1000;
  calls.sockets[0].fire('message', { data: '这不是 JSON' });
  calls.sockets[0].fire('message', { data: JSON.stringify(frame({ time: 0 })) });
  await tick(10);
  assert.equal(service.status().playing.map.title, 'SONG_TITLE');
  assert.equal(calls.subtitles.length, 1, '开打说了一句');
  calls.sockets[0].fire('close');
  const down = service.status();
  assert.equal(down.tosu.connected, false);
  assert.equal(down.tosu.error.code, 'osu.tosu-offline');
  assert.ok(down.tosu.error.error && down.tosu.error.hint.includes('tosu.exe'));
  service.stop();
  const fresh = harness();
  fresh.cfg.enabled = false;
  fresh.service.start();
  assert.equal(fresh.calls.sockets.length, 0, '没开就不连');
  fresh.cfg.enabled = true;
  fresh.service.sync();
  assert.equal(fresh.calls.sockets.length, 1, '打开开关就连');
  fresh.calls.sockets[0].fire('open');
  fresh.cfg.enabled = false;
  fresh.service.sync();
  assert.equal(fresh.calls.sockets[0].closed, true);
  assert.deepEqual([fresh.service.status().tosu.connected, fresh.service.status().tosu.error], [false, null]);
  fresh.service.stop();
}

// ── 6. 设置窗口的操作 ────────────────────────────────────────────────────────
{
  fs.rmSync(PLAYS, { force: true });
  const { state, calls, service } = harness();
  state.reply = 'TEST_LINE';
  const tested = await service.act({ action: 'test' });
  assert.equal(tested.said, 'TEST_LINE');
  assert.ok(calls.complete[0].user.includes('（试一下）') && calls.complete[0].user.includes('4.8 星'));
  assert.equal(tested.plays.length, 0, '试一下不进成绩');
  state.llmReady = false;
  await assert.rejects(service.act({ action: 'test' }), (error) => error.code === 'llm.no-key' && error.hint.includes('Key'));
  await assert.rejects(service.act({ action: 'nope' }), (error) => error.code === 'osu.action-unknown' && Boolean(error.hint));
  state.llmReady = true;
  await service.handleEvent(event('finish', { at: state.clock }));
  assert.equal(service.status().plays.length, 1);
  assert.equal((await service.act({ action: 'clear-plays' })).plays.length, 0);
}

// ── 难段预告开着：难段前后打图中途的点评先不说（2026-11-21）──────────────────────
{
  let quiet = true;
  const frames = [];
  const stub = { quiet: () => quiet, onFrame: (snap, run) => frames.push([snap?.state, run]), status: () => ({ mode: 'voice', marker: 'STUB' }) };
  const { service, state } = harness({ headsUp: stub });
  assert.equal((await service.handleEvent(event('start', { at: state.clock }))).said, true, '开局那句照说');
  state.clock += 41_000;
  assert.deepEqual(await service.handleEvent(event('combo-break', { at: state.clock, lostCombo: 300 })), { said: false, reason: 'heads-up-quiet' });
  assert.ok(service.status().skipped.some((s) => s.reason === 'heads-up-quiet' && s.why.includes('难段')));
  quiet = false;
  assert.equal((await service.handleEvent(event('combo-break', { at: state.clock, lostCombo: 300 }))).said, true, '难段过了照常说');
  quiet = true;
  state.clock += 41_000;
  assert.equal((await service.handleEvent(event('finish', { at: state.clock }))).said, true, '打完那句不压');
  assert.equal(service.status().headsUp.marker, 'STUB');
  // 每一帧都喂给难段预告（不跟着 200 毫秒的节流走）。
  service.handleFrame({ state: { number: 2 }, beatmap: { checksum: 'K' } });
  service.handleFrame({ state: { number: 2 }, beatmap: { checksum: 'K' } });
  assert.equal(frames.length, 2);
  assert.equal(frames[0][0], 'play');
}
{
  // 脚下的 pp 地台环（2026-11-21）：每一帧把 pp / 100 / 50 / miss / 进度给桌面角色（不跟着节流走）；不在打图时 on 是 false
  const huds = [];
  const curves = [];
  const pet = { status: () => ({ enabled: true, visible: true }), speak: () => {}, hud: (d) => huds.push(d), hudCurve: (c) => curves.push(c) };
  const s2 = watch.createOsuWatchService({ config: () => ({ watch: { ...DEFAULTS.watch, ...TEST_WATCH }, rulers: DEFAULTS.rulers }), persona: { info: () => ({ name: 'R', ownerName: 'O', pronoun: '他' }) }, llm: { ready: () => ({ ok: true }), complete: async () => ({ text: 'x', usage: { input: 0, output: 0 } }) }, overlay: { say: () => ({ ok: true }), stop() {}, status: () => ({}) }, pet, deps: { mapInfo: { onFrame() {}, get: () => null, status: () => null }, now: () => 1 } });
  const raw = { state: { number: 2 }, play: { pp: { current: 312.4, fc: 420.4 }, hits: { 100: 12, 50: 1, 0: 2 } }, beatmap: { checksum: 'K', time: { live: 46000, firstObject: 10000, lastObject: 110000 } } };
  s2.handleFrame(raw);
  s2.handleFrame(raw);
  assert.equal(huds.length, 2, '每一帧都给（重复的由桌面窗口那边去掉）');
  assert.equal(curves.at(-1), null, '这一帧没有难度曲线：难度带收起来');
  // 帧里带着 tosu 的难度曲线：按进度压成一圈给桌面窗口（环上的难度带）
  const xaxis = [0, 400];
  for (let x = 10000; x <= 110000; x += 400) xaxis.push(x);
  const aimLine = xaxis.map((x, i) => (i < 2 ? -100 : x > 60000 && x < 64000 ? 5 : 1));
  s2.handleFrame({ ...raw, performance: { graph: { series: [{ name: 'aim', data: aimLine }, { name: 'speed', data: aimLine.map(() => 0.5) }], xaxis } } });
  assert.equal(curves.at(-1).length, 120);
  assert.equal(Math.max(...curves.at(-1)), 1);
  assert.deepEqual(huds[0], { on: true, pp: 312, fc: 420, n100: 12, n50: 1, miss: 2, progress: 0.36 });
  s2.handleFrame({ ...raw, state: { number: 5 } });
  assert.equal(huds.at(-1).on, false, '选歌界面：收起来');
  // 打到一半 tosu 断了（osu! 被关掉）：环要收起来，不能一直挂在桌面上（复核发现）
  let sock = null;
  const s3 = watch.createOsuWatchService({ config: () => ({ watch: { ...DEFAULTS.watch, ...TEST_WATCH, enabled: true }, rulers: DEFAULTS.rulers }), persona: { info: () => ({ name: 'R', ownerName: 'O', pronoun: '他' }) }, llm: { ready: () => ({ ok: true }), complete: async () => ({ text: 'x', usage: { input: 0, output: 0 } }) }, overlay: { say: () => ({ ok: true }), stop() {}, status: () => ({}) }, pet, deps: {
    mapInfo: { onFrame() {}, get: () => null, status: () => null }, now: () => 1,
    connect: (url) => { const ls = {}; sock = { url, addEventListener: (t, fn) => { (ls[t] ??= []).push(fn); }, close() {}, fire: (t, p = {}) => (ls[t] ?? []).forEach((fn) => fn(p)) }; return sock; },
  } });
  s3.start();
  sock.fire('open');
  sock.fire('message', { data: JSON.stringify(raw) });
  assert.equal(huds.at(-1).on, true);
  sock.fire('close');
  assert.equal(huds.at(-1).on, false, 'tosu 断了：收起来');
  s3.stop();
}
{
  // 闸门那一刻还不在难段前后，模型写完要出声时已经在了：这句不说（复核发现会撞上提示音）
  let quiet = false;
  const stub = { quiet: () => quiet, onFrame() {}, status: () => ({ mode: 'voice' }) };
  const { service, state, calls } = harness({ headsUp: stub });
  await service.handleEvent(event('start', { at: state.clock }));
  state.clock += 41_000;
  const shown = calls.subtitles.length;
  state.onComplete = async () => { quiet = true; };
  assert.deepEqual(await service.handleEvent(event('combo-break', { at: state.clock, lostCombo: 300 })), { said: false, reason: 'heads-up-quiet' });
  assert.equal(calls.subtitles.length, shown, '没出字幕、没出声');
  state.onComplete = null;
}

// ── 直播间那几句用的嘴（chatVoice，core/live-chat.js 用）────────────────────────
{
  // 照原样说一句：出字幕、记进「她最近说的」（kind chat + detail）、写日志；嘴在这句念完前不空
  fs.rmSync(PLAYS, { force: true });
  const { state, calls, service, cfg } = harness();
  const chat = service.chatVoice();
  assert.equal(chat.enabled(), true);
  assert.equal(chat.canSpeak(), true, '刚开始嘴是空的');
  assert.equal(chat.phase(), 'idle', '没在打');
  assert.equal(chat.quiet(), false, '难段预告关着');
  const said = await chat.say({ text: 'VIEWER说：你好', kind: 'danmaku', detail: '念弹幕「你好」' });
  assert.deepEqual(said, { ok: true, text: 'VIEWER说：你好' });
  assert.equal(calls.complete.length, 0, '不调模型');
  assert.equal(calls.subtitles.at(-1).text, 'VIEWER说：你好');
  assert.equal(calls.petSpeak.at(-1).text, 'VIEWER说：你好', '桌面角色跟着张嘴');
  assert.ok(calls.logs.includes('[live] 说了：VIEWER说：你好（念弹幕「你好」）'), calls.logs.join('\n'));
  const line = service.status().said[0];
  assert.deepEqual([line.kind, line.chat, line.text, line.detail, line.voiced], ['chat', 'danmaku', 'VIEWER说：你好', '念弹幕「你好」', false]);
  assert.equal(service.status().lastComment.kind, 'chat');
  assert.equal(service.status().lastComment.chat, 'danmaku', '「上一句」带上是哪种，气泡显示「回弹幕」');
  assert.equal(service.status().today.said, 0, '不算进今天说的句数（那是给模型花钱的上限）');
  assert.ok(JSON.parse(fs.readFileSync(PLAYS, 'utf8')).lines.some((l) => l.kind === 'chat' && l.detail === '念弹幕「你好」'), '落盘');
  // 没声音：按字数算张嘴时长
  assert.equal(chat.canSpeak(), false, '还在说');
  assert.deepEqual(await chat.say({ text: '第二句' }), { ok: false, reason: 'talking' }, '不抢上一句');
  state.clock += watch.talkMsFor('VIEWER说：你好') - 1;
  assert.equal(chat.canSpeak(), false);
  state.clock += 1;
  assert.equal(chat.canSpeak(), true, '念完了');
  // 不影响游戏点评的间隔：马上来开局、断连照说
  await service.handleEvent(event('start', { at: state.clock }));
  assert.equal(chat.canSpeak(), false, '游戏那句也占着嘴');
  state.clock += 41_000;
  assert.equal((await service.handleEvent(event('combo-break', { at: state.clock, lostCombo: 300 }))).said, true);
  // 空的话、功能关着
  state.clock += 60_000;
  assert.deepEqual(await chat.say({ text: '   ' }), { ok: false, reason: 'empty' });
  cfg.enabled = false;
  assert.equal(chat.enabled(), false);
  assert.deepEqual(await chat.say({ text: 'X' }), { ok: false, reason: 'off' });
  cfg.enabled = true;
  // 没地方出：不显示字幕又不念
  cfg.output = 'none';
  assert.deepEqual(await chat.say({ text: 'X' }), { ok: false, reason: 'osu.no-output' });
  assert.ok(calls.logs.some((l) => l.startsWith('[live] 没说成（osu.no-output）')));
  cfg.output = 'subtitle';
  assert.equal(chat.canSpeak(), true, '没说成不占嘴');
  // 气泡模式、桌面角色藏着、OBS 也没装：没声音就没说成，不占嘴
  cfg.output = 'bubble';
  state.petVisible = false;
  cfg.voice = true;
  state.ttsReady = false;
  state.tts = new Error('TTS_DOWN');
  assert.equal((await chat.say({ text: 'X' })).ok, false);
  assert.equal(chat.canSpeak(), true);
  fs.rmSync(PLAYS, { force: true });
}
{
  // 念出来：嘴按声音的时长占着；声音可以再听一遍
  fs.rmSync(PLAYS, { force: true });
  const { state, calls, service } = harness({ config: { voice: true } });
  const chat = service.chatVoice();
  state.tts = { bytes: Buffer.from('RIFF_FAKE_WAV'), durationMs: 2500 };
  assert.deepEqual(await chat.say({ text: 'CHAT_LINE', kind: 'superchat', detail: '念醒目留言（30元）' }), { ok: true, text: 'CHAT_LINE' });
  assert.deepEqual(calls.synth, ['CHAT_LINE']);
  assert.equal(calls.subtitles.at(-1).text, 'CHAT_LINE');
  assert.ok(Buffer.isBuffer(calls.subtitles.at(-1).audio), '带着声音');
  assert.equal(service.status().said[0].voiced, true);
  assert.equal(service.status().said[0].canReplay, true, '可以再听一遍');
  state.clock += 2499;
  assert.equal(chat.canSpeak(), false, '声音 2.5 秒，还没念完');
  state.clock += 1;
  assert.equal(chat.canSpeak(), true);
}
{
  // 合成的时候算 busy：再说不行；打图中的事跳过、结束的事排着，直播间那句说完接着说
  fs.rmSync(PLAYS, { force: true });
  const { state, calls, service } = harness({ config: { voice: true } });
  const chat = service.chatVoice();
  state.reply = (n) => `GAME_${n}`;
  await service.handleEvent(event('start', { at: state.clock }));
  state.clock += 60_000;
  const realTts = state.tts;
  let release;
  state.tts = new Promise((resolve) => { release = resolve; });
  const chatting = chat.say({ text: 'CHAT_LINE', kind: 'danmaku', detail: '念弹幕「x」' });
  await tick(10);
  assert.equal(chat.canSpeak(), false, '合成的时候不能再说');
  assert.deepEqual(await chat.say({ text: 'OTHER' }), { ok: false, reason: 'busy' });
  assert.deepEqual(await service.handleEvent(event('combo-break', { at: state.clock, lostCombo: 300 })), { said: false, reason: 'busy' }, '打图中的事跳过（和她在写上一句时一样）');
  assert.deepEqual(await service.handleEvent(event('finish', { at: state.clock, rank: 'S' })), { said: false, reason: 'queued' }, '结束的事排着');
  state.tts = realTts;
  release(realTts);
  assert.equal((await chatting).ok, true);
  await tick(30);
  assert.deepEqual(calls.subtitles.map((l) => l.text), ['GAME_1', 'CHAT_LINE', 'GAME_2'], '排着的结束那句接着说');
  assert.deepEqual(calls.sleeps, [1800], '等直播间那句（声音 1.8 秒）念完再出');
  assert.ok(calls.complete.at(-1).user.includes('打完了'));
  assert.equal(service.status().plays.length, 1, '成绩照记');
}
{
  // 游戏那句不掐直播间那句：等它念完（最多 6 秒）再出字幕 / 出声 / 张嘴 / OBS
  fs.rmSync(PLAYS, { force: true });
  const counterSays = [];
  const counter = { status: () => ({ enabled: true, installed: true, lastError: null }), say: (o) => { counterSays.push({ text: o.text, at: state.clock }); return true; }, react() {} };
  const { state, calls, service } = harness({ config: { voice: true }, counter });
  const chat = service.chatVoice();
  state.reply = (n) => `GAME_${n}`;
  state.tts = { bytes: Buffer.from('RIFF_FAKE_WAV'), durationMs: 2500 };
  const chatAt = state.clock;
  assert.equal((await chat.say({ text: 'SC_LINE', kind: 'superchat' })).ok, true);
  // 醒目留言念到一半打完了：结束那句等它念完
  state.clock += 1000;
  assert.equal((await service.handleEvent(event('finish', { at: state.clock, rank: 'S' }))).said, true);
  assert.deepEqual(calls.sleeps, [1500], '还剩 1.5 秒');
  assert.equal(counterSays.at(-1).text, 'GAME_1');
  assert.equal(counterSays.at(-1).at, chatAt + 2500, '直播间那句念完才出');
  assert.equal(calls.petSpeak.at(-1).text, 'GAME_1');
  // 游戏那句不等游戏那句（照旧）
  calls.sleeps.length = 0;
  state.clock += 60_000;
  assert.equal((await service.handleEvent(event('start', { at: state.clock }))).said, true);
  state.clock += 100;
  assert.equal(chat.canSpeak(), false, '开局那句还在念');
  assert.equal((await service.handleEvent(event('finish', { at: state.clock, rank: 'B' }))).said, true);
  assert.deepEqual(calls.sleeps, [], '上一句是游戏的：不等');
  // 直播间那句很长：最多等 6 秒
  state.clock += 60_000;
  state.tts = { bytes: Buffer.from('RIFF_FAKE_WAV'), durationMs: 20_000 };
  assert.equal((await chat.say({ text: 'LONG_SC' })).ok, true);
  assert.equal((await service.handleEvent(event('finish', { at: state.clock, rank: 'A' }))).said, true);
  assert.deepEqual(calls.sleeps, [watch.CHAT_FINISH_WAIT_MS], '最多等 6 秒');
}
{
  // 打图中途那句（直播间 duringPlay = normal 时会撞上）：等完再看过时；没过时照说
  fs.rmSync(PLAYS, { force: true });
  const { state, calls, service } = harness({ config: { voice: true } });
  const chat = service.chatVoice();
  state.reply = (n) => `GAME_${n}`;
  state.tts = { bytes: Buffer.from('RIFF_FAKE_WAV'), durationMs: 20_000 };
  assert.equal((await chat.say({ text: 'SC_LINE' })).ok, true);
  // 模型写了 11 秒，再等 6 秒：17 秒，超过 16 秒就过时了（不等的话 11 秒还不过时）
  state.delayMs = 11_000;
  assert.deepEqual(await service.handleEvent(event('combo-break', { at: state.clock, lostCombo: 300 })), { said: false, reason: 'stale' });
  assert.deepEqual(calls.sleeps, [watch.CHAT_FINISH_WAIT_MS]);
  assert.deepEqual(calls.subtitles.map((l) => l.text), ['SC_LINE'], '过时的那句没出');
  // 写得快：等完照说
  state.clock += 60_000;
  calls.sleeps.length = 0;
  state.delayMs = 1000;
  state.tts = { bytes: Buffer.from('RIFF_FAKE_WAV'), durationMs: 3000 };
  assert.equal((await chat.say({ text: 'DM_LINE' })).ok, true);
  assert.equal((await service.handleEvent(event('combo-break', { at: state.clock, lostCombo: 300 }))).said, true);
  assert.deepEqual(calls.sleeps, [2000]);
  assert.equal(calls.subtitles.at(-1).text, 'GAME_2');
}
{
  // 等的时候打到难段前后（难段预告开着）：等完再看，不说
  fs.rmSync(PLAYS, { force: true });
  let quietFrom = Infinity;
  const stub = { quiet: (now) => now >= quietFrom, onFrame() {}, status: () => ({}) };
  const { state, calls, service } = harness({ config: { voice: true }, headsUp: stub });
  const chat = service.chatVoice();
  state.reply = (n) => `GAME_${n}`;
  state.tts = { bytes: Buffer.from('RIFF_FAKE_WAV'), durationMs: 4000 };
  assert.equal((await chat.say({ text: 'SC_LINE' })).ok, true);
  quietFrom = state.clock + 2000;
  assert.deepEqual(await service.handleEvent(event('combo-break', { at: state.clock, lostCombo: 300 })), { said: false, reason: 'heads-up-quiet' });
  assert.deepEqual(calls.sleeps, [4000], '先等完');
  assert.deepEqual(calls.subtitles.map((l) => l.text), ['SC_LINE'], '难段前后不插嘴');
}
{
  // 游戏那句正在写：直播间不能插嘴
  fs.rmSync(PLAYS, { force: true });
  const { state, service } = harness();
  const chat = service.chatVoice();
  let release;
  state.onComplete = () => new Promise((resolve) => { release = resolve; });
  const writing = service.handleEvent(event('finish', { at: state.clock }));
  await tick(10);
  assert.equal(chat.canSpeak(), false);
  assert.deepEqual(await chat.say({ text: 'X' }), { ok: false, reason: 'busy' });
  state.onComplete = null;
  release();
  assert.equal((await writing).said, true);
  assert.equal(chat.canSpeak(), false, '刚说完游戏那句，嘴还占着');
  state.clock += watch.talkMsFor('LINE');
  assert.equal(chat.canSpeak(), true);
}
{
  // phase：在打 / 休息段 / 没在打（回放、tosu 没数据了）
  fs.rmSync(PLAYS, { force: true });
  const { state, service } = harness({ config: { midPlay: false } });
  const chat = service.chatVoice();
  const step = (options) => { state.clock += 1000; return service.handleFrame(frame(options)); };
  step({ state: 5 });
  assert.equal(chat.phase(), 'idle', '选歌界面');
  step({ time: 0 });
  assert.equal(chat.phase(), 'play', '开打');
  step({ time: 20_000, score: 20_000, combo: 50 });
  assert.equal(chat.phase(), 'play');
  step({ time: 30_000, score: 30_000, combo: 60, isBreak: true });
  assert.equal(chat.phase(), 'break', '休息段');
  step({ time: 40_000, score: 40_000, combo: 70 });
  assert.equal(chat.phase(), 'play', '休息段完了');
  state.clock += 16_000;
  assert.equal(chat.phase(), 'idle', 'tosu 十几秒没数据：不算在打');
  step({ time: 41_000, score: 41_000, combo: 71 });
  assert.equal(chat.phase(), 'play');
  step({ state: 5 });
  step({ state: 5 });
  assert.equal(chat.phase(), 'idle', '退出到选歌');
  await tick(20);
  // 看回放 / 观战（打的人不是自己）
  const r = harness({ config: { midPlay: false } });
  const chat2 = r.service.chatVoice();
  const step2 = (options) => { r.state.clock += 1000; return r.service.handleFrame(frame(options)); };
  step2({ state: 5 });
  step2({ time: 0, player: 'SOMEONE_ELSE' });
  step2({ time: 5000, player: 'SOMEONE_ELSE', score: 100 });
  assert.equal(chat2.phase(), 'idle', '回放 / 观战不算在打');
  await tick(20);
}
{
  // quiet：难段预告说的「难段前后」
  let quiet = true;
  const stub = { quiet: () => quiet, onFrame() {}, status: () => ({}) };
  const { service } = harness({ headsUp: stub });
  const chat = service.chatVoice();
  assert.equal(chat.quiet(), true);
  quiet = false;
  assert.equal(chat.quiet(), false);
  const broken = harness({ headsUp: { quiet: () => { throw new Error('x'); }, onFrame() {}, status: () => ({}) } });
  assert.equal(broken.service.chatVoice().quiet(), false, '出错当不安静处理，不崩');
}

fs.rmSync(sandbox, { recursive: true, force: true });
console.log('watch: ok');
