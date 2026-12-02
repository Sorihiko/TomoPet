/**
 * 看你打 osu! · 服务：连 tosu、认出时刻、过闸、让模型写一句、显示 / 念出来。
 *
 *   tosu（本机 24050）──WebSocket──▶ events.js 认出时刻 ──▶ 过闸 ──▶ 模型写一句 ──▶ 字幕 / 气泡 / 声音 / OBS
 *
 * 照搬 SurfCore lib/osu/watch.js（闸门规则、提示词、整理那一句、过时丢弃、排队、成绩、小结），依赖换成本项目自己的：
 *   人设（persona.js）、模型（llm.js）、语音（tts-volc.js）、小结（journal.js）、
 *   本地字幕窗口（overlay）、桌面角色（pet）、OBS counter（tosu-counter.js）。
 *
 * 几条写死的规矩（和 SurfCore 一样）：
 *   · 只连本机的 tosu（地址必须是 127.0.0.1 / localhost）。数据只有对局本身。
 *   · 说了没人看得见 / 听得见时不调模型（白花钱）。
 *   · 打的过程中说的话要短，而且有间隔、每首有上限；模型慢了、话过时了就丢掉，不在结算后才蹦出一句「断了」。
 *   · 一场打完后只记一条小结。看回放 / 观战时不说话。
 *   · 失败都带 code / error / hint，设置窗口上看得见。
 */
import fs from 'node:fs';
import { codedError, dataPath, failureOf, isPlainObject } from './store.js';
import { DEFAULTS } from './config.js';
import { assistedMods, createOsuTracker, normalizeSnapshot, progressOf, rankLabel } from './events.js';
import { momentOf, playingAfter } from './moments.js';
import { mouthTrackFromText, mouthTrackFromWav } from './speakable.js';
import { createHeadsUp } from './heads-up.js';
import { createMapInfo, mapInfoText } from './map-info.js';
import { curveFromGraph } from './strain-curve.js';
import { contextOf, detailOf, hideNames, mapName, seconds, startLine, statsOf, timingOf } from './play-log.js';

const PLAYS_KEEP = 60;
/** 「她最近说的」留多少句（存在 plays.json 里）、其中多少句留着声音可以再听一遍（只在内存里）。 */
const LINES_KEEP = 100;
const VOICES_KEEP = 20;
/** 模型写一句话用了这么久还没回来，打图中的话就算过时了。 */
export const STALE_MS = 9000;
/** 要念出来时还得等语音合成：多给几秒。 */
export const STALE_VOICE_MS = 16_000;
/** 语音合成最多等这么久；等不到就只出字。 */
const VOICE_WAIT_MS = 12_000;
/** 游戏那句要出来时直播间那句还在念：最多等它这么久（别把醒目留言掐在半句）。 */
export const CHAT_FINISH_WAIT_MS = 6000;
/** 这么久没有新的一把，算这一场结束（写小结）。 */
const SESSION_IDLE_MS = 15 * 60 * 1000;
const FRAME_GAP_MS = 200;
const RETRY_MARKS = new Set([3, 6, 10, 15, 20, 30]);
/** 休息段里说话：一首歌最多几次、离上一句至少多久。 */
const BREAK_MAX_PER_SONG = 2;
const BREAK_GAP_MS = 15_000;
/** 同一张图开局点评过之后，这么久之内再进来不再点评。 */
const START_REPEAT_MS = 10 * 60_000;
/** 没说的原因 → 给人看的话（设置窗口「最近没说的」）。 */
export const SKIP_TEXT = {
  'heads-up-quiet': '难段前后先不说（难段预告开着：难的地方别插嘴）',
  'mid-play-off': '「打的过程中也说」关着',
  'combo-break-small': '断掉的连击相对这张图太短（不到总连击数的 15%）',
  'combo-mark-small': '这个连击关口相对这张图太小',
  'per-song-max': '这首歌的过程中已经说够了',
  'break-max': '这首歌的休息段已经说过两次',
  'too-soon': '离上一句太近',
  'start-same-map': '这张图十分钟内已经开局点评过',
  'daily-limit': '今天说够了',
  busy: '她正在说上一句',
  replaced: '排着的时候又来了一件结束的事，只说最新的那件',
};
/**
 * 一段连击相对这张图够不够长：至少 floor，而且至少是这张图总连击数的 15%。
 * 真机上 7–8 星的图十几秒就断一次（一首歌里断了六次，长度 58–325），每次都说就成了噪音；
 * 按图的总连击数来看，325 / 1569 值得说，77 / 1569 不值得。读不到总连击数时只看 floor。
 */
const bigEnough = (value, maxCombo, floor) => value >= Math.max(floor, Math.round((Number(maxCombo) || 0) * 0.15));

const rulersOf = (rulers) => (isPlainObject(rulers) ? { ...DEFAULTS.rulers, ...rulers } : DEFAULTS.rulers);

const dayKey = (now) => new Date(now).toLocaleDateString('sv-SE');
const percent = (value) => (value === null || value === undefined ? '' : `${Math.round(value * 100)}%`);
/** 评级的叫法：tosu 的代号（X / XH / SH）翻成 SS / 银SS / 银S，不带长解释（2026-11-30 用户；同一档的说明在提示词规则里）。 */
const rankText = (code) => rankLabel(code) || '?';
/** 一场小结最多多少字（journal 存的时候截在 600），提示词里几条记忆加起来最多多少字。 */
const SUMMARY_MAX = 450;
const MEMORY_MAX = 1400;
/** 评级排第几（SS 是 0，银的和不银的同一档，认不出的排最后），挑一场里打得最好的一把用。 */
const rankOrder = (code) => { const i = ['SS', 'S', 'A', 'B', 'C', 'D'].indexOf(rankLabel(code).replace('银', '')); return i < 0 ? 6 : i; };
/**
 * 「哪张图、多难」。tosu 给的星数是**算上当前 mod 之后**的（开 DT 的 7.12 星，不开可能只有 5 星多）。
 * 用户说过：「我开完 dt 才 7.12 星，她以为我拿 7.12 星开 dt」——所以有 mod 时要写成「开了 DT，算上 mod 是 7.12 星」。
 */
/**
 * 会改星数的 mod（2026-11-30）：只有开了这些才写「算上 mod」，免得 HD / NF / SD 这种不改星数的被说成「开 HD 涨到 5.8 星」。
 * RX / AP 也算（星数照它们的玩法重算过）。
 */
const STAR_MODS = ['DT', 'NC', 'HT', 'DC', 'HR', 'EZ', 'FL', 'RX', 'AP', 'DA', 'WU', 'WD'];
const changesStars = (mods) => STAR_MODS.some((code) => hasMod(mods, code));
const starsText = (stars, mods) => (stars ? (mods ? (changesStars(mods) ? `开了 ${mods}，算上 mod 是 ${stars} 星` : `开了 ${mods}，${stars} 星`) : `${stars} 星`) : (mods ? `开了 ${mods}` : ''));

/**
 * 这张图的速度：快慢在这里判断好再交给模型，不让她自己换算（开了 DT 之后的数她换算不对）。
 * 尺子在设置的 rulers 里，默认值是 2026-11-19 用户给的：「240bpm 很快我点不动，140 这图 bpm 比较慢」「ar9 以上是普通，9 以下算慢」。
 */
export function bpmFeel(bpm, rulers) {
  const r = rulersOf(rulers);
  if (!(bpm > 0)) return '';
  if (bpm >= r.bpmVeryFast) return r.bpmVeryFastNote ? `很快，${r.bpmVeryFastNote}` : '很快';
  if (bpm >= r.bpmFast) return '偏快';
  if (bpm > r.bpmSlowMax) return '中等';
  return '偏慢';
}
/**
 * AR（圈出现得多快）。2026-11-20 用户纠正：「ar10 以下 ar 越低谱面越难，ar10 以上才是越高越难」。
 * AR 低不是「简单」：圈在屏幕上留得久、挤在一起，更难读。所以「慢 / 快」后面直接写上难不难，
 * 不让模型从「偏慢」推出「好打」。
 * 难度的分界固定是 10（游戏本身的规律，用户说的就是 10），不跟尺子走；尺子（arSlowBelow / arFastAbove）只决定叫不叫「偏慢 / 偏快」。
 */
export const AR_PIVOT = 10;
export function arFeel(ar, rulers, { slowed = false } = {}) {
  const r = rulersOf(rulers);
  if (!(ar > 0)) return '';
  // 2026-11-30：开了 HT 时用户的 AR 规矩照旧（10 以下越低越难读），放慢另说一句：整首歌慢了，节奏上是变简单的。
  // slowed 是变慢的那个 mod（HT / DC），没有是 false
  const hard = ar < AR_PIVOT ? `；AR ${AR_PIVOT} 以下是越低越难读，${slowed ? `${slowed} 把 AR 压到这么低，` : ''}这个 AR 更难读` : '';
  const slow = slowed ? `；${slowed} 整首歌放慢了，节奏上是变简单的` : '';
  if (ar < r.arSlowBelow) return `偏慢（他觉得 ${r.arSlowBelow} 以下就算慢${hard}${slow}）`;
  if (ar > r.arFastAbove) return ar > AR_PIVOT ? `偏快（AR ${AR_PIVOT} 以上越高越难）` : '偏快';
  return '普通';
}

/** mods 里有没有某个 mod（tosu 给的是连写的两位代号，比如 "HDDT"、"EZ"；也认用逗号 / 空格隔开的）。 */
export function hasMod(mods, code) {
  return (String(mods || '').toUpperCase().match(/[A-Z0-9]{2}/g) ?? []).includes(String(code).toUpperCase());
}

/**
 * EZ（Easy）名字叫「简单」，实际是**增加难度**的（2026-11-20 用户纠正：「EZ mod 是增加难度的不是降低难度的」）：
 * 它把 AR 压得很低，圈挤在一起更难读。偏偏 EZ 会把星数算低，模型一看「开了 EZ、星数低」就会说成「降难度」。
 * 所以只要 mods 里有 EZ，就在图的描述后面跟一句说明。
 * 不写「星数变小了」：EZ 和 DT 一起开时星数其实是变大的，而且模型手里没有不开 mod 的星数可以比。
 */
const EZ_NOTE = '（EZ 是增加难度的 mod：它把 AR 压低、圈更难读；EZ 会把星数算低，别拿星数说它简单）';
/**
 * 「替他打」的 mod（2026-11-30，summaries.json 里真有 RX 的几场被当成正常成绩夸）：开了就在图的描述后面跟一句。
 * 不带人称（称呼可能是她 / TA）。
 */
const ASSIST_NOTE = {
  RX: '（RX 是 Relax：游戏自动点，只管瞄准；不上榜、没有 pp，星数和 pp 跟正常打的没法比，别拿来夸难度）',
  AP: '（AP 是 Autopilot：光标自动移，只管点；不上榜、没有 pp，星数和 pp 跟正常打的没法比，别拿来夸难度）',
  AT: '（AT 是 Autoplay：游戏全自动打，不是本人打的）',
  CN: '（CN 是 Cinema：游戏全自动打，不是本人打的）',
};
const assistNote = (mods) => ASSIST_NOTE[assistedMods(mods)] || '';
/** 常见 mod 的一句话说明（2026-11-30）：只在开局和打完时带，只说开了的；DT / EZ / RX / AP 别处说过了。 */
const MOD_NOTES = [
  ['HD', 'HD 是缩圈不显示、圈会淡出，靠读图，星数基本不变'],
  ['HR', 'HR 是圈更小、AR 和判定更严，谱面上下翻转'],
  ['NC', 'NC 就是 DT（1.5 倍速），只是音调变高'],
  ['HT', 'HT 是 0.75 倍速，降难度的'],
  ['FL', 'FL 是只看得见光标附近一圈'],
  ['NF', 'NF 是不会失败，分数只算一半'],
];
export function modNotes(mods) {
  const notes = MOD_NOTES.filter(([code]) => hasMod(mods, code)).map(([, note]) => note);
  return notes.length ? `mod：${notes.join('；')}。` : '';
}
function csFeel(cs) {
  if (!(cs > 0)) return '';
  if (cs >= 5) return '圈很小';
  if (cs <= 3) return '圈很大';
  return '';
}
/**
 * 「BPM 225（算上 DT），很快…；AR 10.3（不开 mod 是 9），偏快；CS 4」——读不到的项不写。
 * streamTapBpm：谱面里最快的串按 1/4 拍连点是多少 BPM（core/patterns.js；还没分析完是 null）。
 * 2026-11-30：「240 左右就点不动」说的是串（连着点），不是谱面 BPM——开 DT 的跳图 BPM 过了 240，半拍一下根本不用连点。
 * 所以「很快 / 偏快」照旧按谱面 BPM 叫，「点不动」那句只跟着够快的串说；不知道有没有串时写明是说串。
 */
/** 变速的那个 mod（BPM 后面写「算上 DT」，不写「算上 HDDT」）。 */
const speedModOf = (mods) => ['NC', 'DT', 'HT', 'DC'].find((code) => hasMod(mods, code)) || '';
function tapNote(bpm, r, streamTapBpm) {
  const note = r.bpmVeryFastNote;
  if (!note) return '';
  if (typeof streamTapBpm === 'number') {
    if (streamTapBpm >= r.bpmVeryFast) return `；最快的串连点到 ${streamTapBpm} BPM，${note}`;
    // 2026-11-30 复核：原来写「不用一直连着点」说过头了（慢一点的串也得连着点），只说串没这么快、最快的多快
    if (!(bpm >= r.bpmVeryFast)) return '';
    return streamTapBpm > 0 ? `；不过图里的串没这么快（最快的串连点 ${streamTapBpm} BPM）` : '；不过图里没有成段的串';
  }
  return bpm >= r.bpmVeryFast ? `（这么快的串的话，${note}）` : '';
}
export function mapDetail(map = {}, mods = '', rulers, { streamTapBpm = null } = {}) {
  const parts = [];
  if (map.bpm > 0) {
    const notes = [
      mods && Math.abs((Number(map.rate) || 1) - 1) > 0.01 ? `算上 ${speedModOf(mods) || mods}` : '',
      map.bpmMin > 0 && map.bpmMax > 0 && map.bpmMax - map.bpmMin >= 5 ? `有变速，${map.bpmMin}–${map.bpmMax}` : '',
    ].filter(Boolean);
    // 开了 RX / AT 不用自己点：不带「点不动」那句（2026-11-30）
    const r = rulersOf(rulers);
    const tapless = ['RX', 'AT', 'CN'].includes(assistedMods(mods));
    const feel = `${bpmFeel(map.bpm, { ...r, bpmVeryFastNote: '' })}${tapless ? '' : tapNote(map.bpm, r, streamTapBpm)}`;
    parts.push(`BPM ${map.bpm}${notes.length ? `（${notes.join('，')}）` : ''}，${feel}`);
  }
  if (map.ar > 0) {
    const was = map.arOriginal > 0 && Math.abs(map.arOriginal - map.ar) >= 0.05 ? `（不开 mod 是 ${map.arOriginal}）` : '';
    parts.push(`AR ${map.ar}${was}，${arFeel(map.ar, rulers, { slowed: !hasMod(mods, 'EZ') && ['HT', 'DC'].find((code) => hasMod(mods, code)) })}`);
  }
  if (map.cs > 0) {
    const was = map.csOriginal > 0 && Math.abs(map.csOriginal - map.cs) >= 0.05 ? `（不开 mod 是 ${map.csOriginal}）` : '';
    const feel = csFeel(map.cs);
    parts.push(`CS ${map.cs}${was}${feel ? `，${feel}` : ''}`);
  }
  return parts.join('；');
}

/**
 * 这张图主要考什么（2026-11-21 用户：用 tosu 算好的 aim / 手速星数，开局说「偏 aim 还是偏手速」）。纯函数。
 * tosu 的 beatmap.stats.stars.aim / speed（算上 mod）。aim 星数一般本来就比手速高一点，所以：
 *   aim ≥ 手速 × AIM_HEAVY_RATIO 才算偏 aim；手速比 aim 还高就算偏手速；中间说差不多。门槛是估的，听着不对再调。
 * sliderFactor（去掉滑条的 aim / 全部 aim）小于 0.9：滑条占了不少难度。读不到星数返回空串。
 */
export const AIM_HEAVY_RATIO = 1.4;
export function skillFeel(map = {}) {
  const aim = Number(map.starsAim) || 0;
  const speed = Number(map.starsSpeed) || 0;
  if (!(aim > 0 && speed > 0)) return '';
  // 2026-11-30：不报分项星数。aim / 手速只是总星数的组成部分（各自天生只有总数一半左右），和总星数写在一起，
  // 她会说「手速才 3.2 星，不难」。只给比较的结论。
  const main = aim >= speed * AIM_HEAVY_RATIO ? '偏 aim（aim 那部分明显比手速难）' : speed > aim ? '偏手速（手速那部分比 aim 还难）' : 'aim 和手速两样都要（差不多难）';
  const sf = Number(map.sliderFactor) || 0;
  return `${main}${sf > 0 && sf < 0.9 ? '，滑条也占了不少难度' : ''}`;
}

const mapLine = (map, mods) => {
  const level = starsText(map.stars, mods);
  return `《${map.title || '（读不到歌名）'}》${map.version ? ` [${map.version}]` : ''}${level ? `，${level}` : ''}${hasMod(mods, 'EZ') ? EZ_NOTE : ''}${assistNote(mods)}`;
};

/**
 * 这一把还能不能 SS（打的过程中那几种事件后面带上，让她照着说，不让她自己推）。
 * 2026-11-30 朋友那边：99% 准确率时她说「99acc 稳住就能SS了」——SS 要 100% 准确率，出过一个 100 / 50 / miss 就不可能了。
 * 先看 100 / 50 / miss 的个数，读不到再看准确率；都读不到就不写。
 */
export function ssChance(event = {}) {
  const counts = [event.n100, event.n50, event.miss].filter((n) => typeof n === 'number' && Number.isFinite(n));
  const acc = typeof event.acc === 'number' && Number.isFinite(event.acc) ? event.acc : null;
  if (counts.some((n) => n > 0) || (acc !== null && acc < 100)) return '这一把已经不可能 SS 了（SS 要 100% 准确率，已经出过 100 / 50 / miss），别说「稳住就能 SS」。';
  // 2026-11-30：滑条断了那个滑条就拿不到 300（stable 等滑条结束才判 100，tosu 的滑条断计数当场就动），连击断过同理
  if (event.sliderBreak === true || event.sliderBreaks > 0) return '这一把已经不可能 SS 了（断过滑条，那个滑条拿不到 300），别说「稳住就能 SS」。';
  if (event.fcAlive === false) return '这一把已经不可能 SS 了（连击断过），别说「稳住就能 SS」。';
  if (counts.length || acc !== null) return '到现在一个 100、50、miss 都没有，还是满准度：接下来一个都不出错，打完就是 SS。';
  return '';
}

/**
 * 打的过程中游戏自己算的评级（tosu 的 play.rank.current，events.js 放在 event.rank）。2026-11-30 用户：
 * 评级看 300 占的比例，不是准确率，她从准确率推会推错，所以直接给。读不到不写。
 */
export function liveRank(event = {}) {
  const label = rankLabel(event.rank);
  return label ? `按现在的判定是 ${label}（游戏自己算的）。` : '';
}

/**
 * 全连还在不在（打的过程中）。2026-11-30 用户定的：全连 = 从头到尾连击没断（没有 miss、没有滑条断），
 * 漏几个滑条尾也算。事件上的 fcAlive 是 events.js 算好的；没有这个字段不写。
 */
export function fcState(event = {}) {
  if (typeof event.fcAlive !== 'boolean') return '';
  if (event.fcAlive) return '到现在连击一次都没断过，还是全连。';
  const why = event.miss > 0 ? '有过 miss' : event.sliderBreaks > 0 ? '滑条断过，miss 虽然是 0' : '连击断过';
  return `全连已经没了（${why}），别说「稳住全连」。`;
}

/** 打完时算不算全连、为什么（2026-11-30 用户：不是只有满连击才算，连击没断、只是少接了几个滑条尾也是全连）。 */
function fcResult(event) {
  const max = Number(event.map?.maxCombo) || 0;
  if (event.fullCombo) {
    return max > 0 && event.peakCombo < max ? `是全连（FC）（少接了几个滑条尾，最大连击 ${event.peakCombo} / ${max} 也算全连）。` : '是全连（FC）。';
  }
  if (event.miss > 0) return `不是全连（有 ${event.miss} 个 miss）。`;
  if (event.sliderBreaks > 0) return `不是全连：miss 是 0，但滑条断了 ${event.sliderBreaks} 次（滑条断不算 miss，但连击断了）。`;
  return '不是全连：miss 是 0，但连击中途断过。';
}

/**
 * 把一个事件写成给模型看的「刚才发生了什么」。纯函数。
 * @param {object} event
 * @param {{pronoun?:string, rulers?:object}} [opts]  pronoun：他 / 她 / TA（默认「他」）
 */
export function describeEvent(event, { pronoun = '他', rulers, mapInfo = null } = {}) {
  const p = pronoun || '他';
  const where = event.progress === null || event.progress === undefined ? '' : `（打到 ${percent(event.progress)}）`;
  const song = mapLine(event.map, event.mods);
  // 多人房（2026-11-30）：名次只按分数排（房间按准确率 / 连击定输赢读不到）；组队赛只说两队总分差，队友不算对手
  const teamText = (team) => (team && Number.isFinite(team.margin) ? `${p}这队总分${team.margin > 0 ? `领先对面 ${team.margin} 分` : team.margin < 0 ? `落后对面 ${-team.margin} 分` : '和对面打平'}` : '');
  const place = !(event.multi && event.place) ? ''
    : event.place.team ? `这是多人房的组队赛，${teamText(event.place.team)}（按分数算）。`
    : `这是多人房（mp），按分数${p}排第 ${event.place.rank}（一共 ${event.place.players} 个人）。`;
  const who = Array.isArray(event.names) && event.names.length ? event.names.map((name) => `「${name}」`).join('、') : '';
  // 速度和圈的大小只在开局那一句带上（用户：「改成开局说吧」）。
  const detail = event.kind === 'start' ? mapDetail(event.map, event.mods, rulers, { streamTapBpm: mapInfo?.streamTapBpm ?? null }) : '';
  // 打的过程中：游戏自己算的这一刻的评级、还能不能 SS，直接告诉她（开局还没开始打、结束时有真的评级，不用）。
  // 2026-11-30 用户：评级看 300 的比例，不是准确率，别让她从准确率推
  const ss = ['combo', 'combo-break', 'acc-drop', 'break', 'rank-up', 'rank-down'].includes(event.kind) ? `${liveRank(event)}${ssChance(event)}` : '';
  // 全连还在不在（断连那一句自己说了断没断，不重复）
  const fc = ['combo', 'acc-drop', 'break', 'rank-up', 'rank-down'].includes(event.kind) ? fcState(event) : '';
  switch (event.kind) {
    case 'start': {
      // 这是张什么图：玩家标签（osu! 官网）+ 从谱面看（core/map-info.js，2026-11-21）。还没准备好就不说。
      // 「这是张什么图」放在 BPM 这些数前面（2026-11-21 用户：开局应该优先报玩家标签的信息）
      const kind = mapInfoText(mapInfo);
      // 主要考什么：偏 aim 还是偏手速（tosu 算好的星数）
      const skill = skillFeel(event.map);
      return `${p}刚开始打一张图：${song}。${kind}${skill ? `主要考的：${skill}。` : ''}${detail ? `这张图：${detail}。` : ''}${modNotes(event.mods)}${event.retries ? `这张已经重开了 ${event.retries} 次。` : ''}`;
    }
    case 'combo':
      return `${p}正在打${song}，连击刚过 ${event.mark}${where}，现在准确率 ${event.acc}%，miss ${event.miss} 个。${fc}${ss}`;
    case 'combo-break': {
      const how = event.sliderBreak ? '断在了滑条上（slider break：没漏点，是滑条没跟住）' : '断了';
      const lost = event.fcLost ? '这一把之前连击一次都没断过，这一断全连（FC）就没了。' : '';
      return `${p}正在打${song}，${event.lostCombo} 连${how}${where}。${lost}现在准确率 ${event.acc}%，miss ${event.miss} 个。${ss}`;
    }
    case 'acc-drop': {
      const bad = [event.new100 > 0 ? `${event.new100} 个 100` : '', event.new50 > 0 ? `${event.new50} 个 50` : ''].filter(Boolean).join('、');
      return `${p}正在打${song}，刚才 ${event.seconds} 秒里连着出了 ${bad}，准确率从 ${event.accFrom}% 掉到 ${event.acc}%${where}。到现在一共 ${event.n100} 个 100、miss ${event.miss} 个。${fc}${ss}`;
    }
    case 'break':
      return `${p}正在打${song}，现在到了休息段${where}，手是闲着的。到现在：${event.pp ? `pp 是 ${event.pp}（只算已经打过的部分，打完一般会更高），` : ''}准确率 ${event.acc}%，100 有 ${event.n100} 个${event.n50 ? `，50 有 ${event.n50} 个` : ''}，miss ${event.miss} 个，最长 ${event.peakCombo} 连。${fc}${ss}${detail ? `这张图：${detail}。` : ''}`;
    case 'rank-up':
      if (event.team) return `${p}在多人房的组队赛里打${song}，刚按分数${who ? `超过了对面的${who}` : '超过了对面的人'}${where}。${teamText(event.team)}。${fc}${ss}`;
      return `${p}在多人房（mp）里打${song}，刚${who ? `超过了${who}` : '往上超了人'}，按分数从第 ${event.from} 升到第 ${event.to}（一共 ${event.players} 个人）${where}。${fc}${ss}`;
    case 'rank-down':
      if (event.team) return `${p}在多人房的组队赛里打${song}，刚按分数被对面的${who || '人'}超过了${where}。${teamText(event.team)}。${fc}${ss}`;
      return `${p}在多人房（mp）里打${song}，刚${who ? `被${who}超过了` : '被人超过了'}，按分数从第 ${event.from} 掉到第 ${event.to}（一共 ${event.players} 个人）${where}。${fc}${ss}`;
    case 'retry':
      return `${p}把${song}重开了，这是第 ${event.retries} 次重开。上一把${event.before?.progress != null ? `打到 ${percent(event.before.progress)}` : '没打多远'}，准确率 ${event.before?.acc ?? '?'}%，miss ${event.before?.miss ?? '?'} 个。`;
    case 'finish':
      return `${p}打完了${song}。成绩：评级 ${rankText(event.rank)}，准确率 ${event.acc}%，最大连击 ${event.peakCombo}${event.map.maxCombo ? ` / ${event.map.maxCombo}` : ''}，miss ${event.miss} 个${event.pp ? `，${event.pp}pp${assistedMods(event.mods) ? `（开了 ${assistedMods(event.mods)} 不算数）` : ''}` : ''}。${fcResult(event)}${modNotes(event.mods)}${event.retries ? `这张之前重开了 ${event.retries} 次。` : ''}${place}`;
    case 'fail': {
      // 开着 PF / SD 是一失误就判失败，不是血条没了（2026-11-30；tosu 可能给 SDPF，先看 PF）
      const cause = hasMod(event.mods, 'PF') ? '开着 PF（Perfect：出一个不是 300 的或者断一次连就直接判失败），不是没血了'
        : hasMod(event.mods, 'SD') ? '开着 SD（Sudden Death：miss 或滑条断，断一次连就直接判失败），不是没血了' : '没血了';
      return `${p}打${song}，${cause}，失败${where}。当时准确率 ${event.acc}%，miss ${event.miss} 个，最长 ${event.peakCombo} 连。${place}`;
    }
    case 'quit': {
      // 2026-11-30：照真的进度说（原来一律「打到一半」，真机有打到 89%、92% 才退的）
      const pr = event.progress;
      const how = typeof pr !== 'number' ? '中途退出了' : pr >= 0.85 ? '都快打完了，却退出了' : pr >= 0.6 ? '打了一大半退出了' : pr >= 0.4 ? '打到一半左右退出了' : '打了不到一半就退出了';
      return `${p}打${song}，${how}${where}。当时准确率 ${event.acc}%，miss ${event.miss} 个。`;
    }
    default:
      return '';
  }
}

/**
 * 断连 / 连击关口那一句里，连击数后面没带单位（「啊 998 断了」）：补上「combo」。纯函数。
 * 2026-11-20 真机：打图中的话限 18 个字，模型为了省字把单位丢了，用户：「应该是 998 combo 断了，不是九九八断了」。
 * 已经带了单位（998 连 / 998combo / 998x / 998 个……）或者前面就是「连击 / combo」的不动。
 */
const COMBO_UNIT_AFTER = /^\s*(?:连|combo|x|个|次|下|分|pp|%|％|星|bpm|miss|点)/i;
const COMBO_WORD_BEFORE = /(?:连击|连|combo)\s*$/i;
/**
 * 50 / 100 / 300 也是判定（2026-11-30 复核：100 连击那一句里「一个100都没有」被改成「一个100 combo 都没有」）。
 * 这三个数前面是「个 / 出 / 没 / 吃 / 全是……」、后面是「都 / 也 / 、 / 和……」时当判定，不加单位。
 */
const JUDGEMENTS = new Set([50, 100, 300]);
const JUDGEMENT_BEFORE = /(?:个|出|出了|出过|没|没有|吃|吃了|全是|都是|全|零|几)\s*$/;
const JUDGEMENT_AFTER = /^\s*(?:都|也|、|和|跟|或)/;
export function unitizeCombo(line, event) {
  const n = event?.kind === 'combo-break' ? event.lostCombo : event?.kind === 'combo' ? event.mark : null;
  if (!Number.isInteger(n) || n <= 0 || typeof line !== 'string') return line;
  return line.replace(new RegExp(`(?<![\\d.．])${n}(?![\\d.．])`, 'g'), (num, offset, str) => {
    if (COMBO_UNIT_AFTER.test(str.slice(offset + num.length)) || COMBO_WORD_BEFORE.test(str.slice(Math.max(0, offset - 6), offset))) return num;
    if (JUDGEMENTS.has(n) && (JUDGEMENT_BEFORE.test(str.slice(Math.max(0, offset - 3), offset)) || JUDGEMENT_AFTER.test(str.slice(offset + num.length)))) return num;
    const next = str.charAt(offset + num.length);
    // 后面紧跟着字（「998断了」）就空一格；后面是空格、标点或结尾就不加。
    return /[\p{L}\p{N}]/u.test(next) ? `${num} combo ` : `${num} combo`;
  });
}

const END_KINDS = new Set(['finish', 'fail', 'quit']);
/** 日志里写「说了（断连）：……」用的名字（2026-11-22 用户：「有没有办法看别人桌宠说了什么」）。 */
const KIND_LABEL = { start: '开局', combo: '连击关口', 'combo-break': '断连', 'acc-drop': '掉准度', break: '休息段', 'rank-up': '超人', 'rank-down': '被超', retry: '重开', finish: '打完', fail: '失败', quit: '退出', test: '试一句' };
const kindLabelOf = (event) => (event?.test ? KIND_LABEL.test : KIND_LABEL[event?.kind] || String(event?.kind ?? ''));
// 「气泡没地方出」的几种错：桌面角色打开 / OBS 角色装好以后就不成立了。
const BUBBLE_BLOCKED = new Set(['osu.pet-hidden', 'osu.pet-unavailable']);

/** 一句话按字数算的「张嘴时长」（没有声音时）。 */
export const talkMsFor = (line) => Math.min(6000, Math.max(1200, Array.from(String(line)).length * 230));

/**
 * @param {object} opts
 * @param {() => object} opts.config      完整设置（config.js 的 get()）
 * @param {{info():object}} opts.persona
 * @param {{ready():object, complete(o:object):Promise<object>}} opts.llm
 * @param {{ready():object, synthesize(t:string):Promise<{bytes:Buffer,durationMs:number}>}} [opts.tts]
 * @param {{say(o:object):any, stop():void, status():object}} opts.overlay   本地字幕窗口（也负责放声音）
 * @param {{status():object, speak(o:object):any}} [opts.pet]   桌面角色
 * @param {{sync(o:object):Promise<object>, say(o:object):boolean, status():object}} [opts.counter]  OBS counter
 * @param {{append(o:object):boolean, recent(n:number):object[]}} [opts.journal]
 * @param {(…args:any[]) => void} [opts.log]
 * @param {object} [opts.deps]  测试用：connect(url) / now()
 */
export function createOsuWatchService({ config, persona, llm, tts = null, overlay, pet = null, counter = null, journal = null, osuApi = null, log = () => {}, deps = {} } = {}) {
  const d = { now: Date.now, sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)), connect: (url) => new WebSocket(url), playsFile: () => dataPath('plays.json'), ...deps };
  const fullConfig = () => config();
  const watchOf = () => fullConfig().watch;
  const tracker = createOsuTracker();
  // 难段预告（core/heads-up.js）：和平时说话分开走，每一帧都喂（不节流），到点直接放事先合成好的短句。
  const headsUp = deps.headsUp || createHeadsUp({ config: fullConfig, tts, overlay, pet, counter, log, deps: { now: () => d.now() } });
  // 这是张什么图（玩家标签 + 从谱面看）：选到图就在后台准备，开局点评时带上。
  const mapInfo = deps.mapInfo || createMapInfo({ config: fullConfig, osuApi, log });
  let socket = null;
  let stopped = true;
  let reconnectTimer = null;
  let configTimer = null;
  let connectedUrl = '';
  let connected = false;
  let lastFrameAt = 0;
  let lastHandledAt = 0;
  let connectError = null;
  let lastError = null;
  let voiceError = null;
  let lastComment = null;
  let skipped = [];
  let lastSaidAt = 0;
  let busy = false;
  // 上一句（游戏的或者直播间的）什么时候念完 / 字幕放完：直播间那几句要等嘴空出来才说（chatVoice）。
  let mouthFreeAt = 0;
  // 正在放的那句是直播间的（'chat'）还是游戏的（'game'）：游戏那句只等直播间那句念完，不等游戏的。
  let mouthKind = 'game';
  // 排着的结束事件（或重开，见 handleEvent）；正在写的是哪件事。
  let pendingEnd = null;
  let saying = null;
  // 每结束一把加一（重开也算结束了上一把）：模型写打图中的那句话时，如果这一把已经结束了，那句话就过时了。
  let endSeq = 0;
  // 角色的姿势：在不在打图（打图时专注、休息段喝水），上一次告诉 OBS 页面「还在打」是什么时候（心跳，见 sync）。
  let playing = false;
  let lastPlayBeat = 0;
  // 上一次 sync 时功能开没开（null = 还没 sync 过）：关掉的那一下收字幕窗口，之后不再反复收。
  let wasEnabled = null;
  let song = { key: '', said: 0, breakSaid: 0 };
  // 开局点评过的图 → 什么时候说的（同一张图十分钟内不重复点评）。
  const opened = new Map();
  const openedRecently = (event, now) => {
    for (const [key, at] of opened) if (now - at > START_REPEAT_MS) opened.delete(key);
    return opened.has(`${event.map.title}|${event.map.version}`);
  };
  let recentLines = [];
  let session = { startedAt: 0, lastAt: 0, plays: [] };
  const usage = { day: '', calls: 0, input: 0, output: 0 };
  let store = readPlays();
  // 总览气泡里的「上一句」：重开程序后接着显示存下来的最后一句（复核发现：原来重开后气泡是空的，旁边的列表里却有 100 句）
  {
    const tail = store.lines.at(-1);
    if (tail) lastComment = { at: tail.at, kind: tail.kind, ...(tail.test ? { test: true } : {}), ...(tail.chat ? { chat: tail.chat } : {}), text: tail.text, voiced: Boolean(tail.voiced) };
  }
  // 最近几句的声音（只在内存里，重开程序就没了）：设置窗口「她最近说的」里点「再听一遍」用
  const voices = new Map();
  let lineSeq = 0;

  function readPlays() {
    try {
      const value = JSON.parse(fs.readFileSync(d.playsFile(), 'utf8'));
      const lines = Array.isArray(value?.lines) ? value.lines.filter((line) => isPlainObject(line) && typeof line.text === 'string' && typeof line.id === 'string') : [];
      if (value?.version === 1 && Array.isArray(value.items)) return { items: value.items, said: isPlainObject(value.said) ? value.said : {}, lines: lines.slice(-LINES_KEEP) };
    } catch {}
    return { items: [], said: {}, lines: [] };
  }

  function persist() {
    try {
      const file = d.playsFile();
      const days = Object.keys(store.said).sort().slice(-7);
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, items: store.items.slice(-PLAYS_KEEP), said: Object.fromEntries(days.map((day) => [day, store.said[day]])), lines: store.lines.slice(-LINES_KEEP) }, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (error) { log('[osu] 写记录失败：', String(error?.message ?? error).slice(0, 120)); }
  }

  const saidToday = (now) => Number(store.said[dayKey(now)]) || 0;

  function recordPlay(event) {
    const item = {
      at: event.at, result: event.kind, title: event.map.title, artist: event.map.artist, version: event.map.version, stars: event.map.stars,
      mods: event.mods || '', rank: event.kind === 'finish' ? event.rank || '' : '', acc: event.acc, peakCombo: event.peakCombo, maxCombo: event.map.maxCombo,
      miss: event.miss, pp: event.kind === 'finish' ? event.pp || 0 : 0, progress: event.progress, fullCombo: event.fullCombo === true, retries: event.retries,
      ...(Number.isFinite(event.sliderBreaks) ? { sliderBreaks: event.sliderBreaks } : {}),
    };
    store.items = [...store.items, item].slice(-PLAYS_KEEP);
    if (!session.startedAt) session.startedAt = event.at;
    session.lastAt = event.at;
    session.plays.push(item);
    persist();
  }

  /**
   * 小结里一把算不算全连（2026-11-30 用户定的：连击从头到尾没断就是全连，漏几个滑条尾也算）。
   * 原来写「miss 0 个」，没 miss 但滑条断了的那把会被当成全连记下来。
   */
  const playFc = (play) => {
    if (play.fullCombo) return play.maxCombo > 0 && play.peakCombo < play.maxCombo ? '全连（漏了几个滑条尾，也算全连）' : '全连';
    if (play.miss > 0) return `miss ${play.miss} 个`;
    return play.sliderBreaks > 0 ? `没有 miss，但滑条断了 ${play.sliderBreaks} 次，不是全连` : '没有 miss，但连击断过，不是全连';
  };

  /** 一场打完（很久没有新的一把，或者功能被关掉）：只记一条小结。 */
  function closeSession(now, wcfg) {
    const plays = session.plays;
    session = { startedAt: 0, lastAt: 0, plays: [] };
    recentLines = [];
    if (!plays.length || !wcfg.remember || !journal) return false;
    const passed = plays.filter((play) => play.result === 'finish');
    if (!passed.length && plays.length < 3) return false; // 随手点开又退出的不值得记
    const p = personaInfo().pronoun;
    const fails = plays.filter((play) => play.result === 'fail');
    // 2026-11-30：小结有字数预算（SUMMARY_MAX）。开头和打得最好的那句一定留，别的照顺序放，放不下的整句不要，
    // 不让 journal 的 600 字截在半句上
    const parts = [];
    const add = (text, must = false) => parts.push({ text, must });
    add(`【看${p}打 osu】那一场看${p}打了 ${plays.length} 把，打完 ${passed.length} 把${fails.length ? `，失败 ${fails.length} 把` : ''}。`, true);
    // 只说「星数最高」，不说「最难」：星数算上了 mod，而 EZ 会把星数算低、实际却更难（2026-11-20 用户纠正），按星数排出来的不一定最难。
    const ezMark = (play) => (hasMod(play.mods, 'EZ') ? '；EZ 是增加难度的 mod，别拿星数说它简单' : '');
    const nameOf = (play) => `《${play.title}》${play.version ? ` [${play.version}]` : ''}`;
    const headOf = (play) => `${nameOf(play)}（${starsText(play.stars, play.mods) || '读不到难度'}${ezMark(play)}）`;
    // 2026-11-30：原来只记星数最高的一把，常常是一把挑战的 B，同一场里 98% 的那把反而没记。
    // 先记打得最好的（pp 高的优先，再看评级、准确率），星数最高的那把不是同一把才另记一句。
    // RX / AP 这类辅助 mod 打完的不参加「打得最好 / 星数最高」（2026-11-30：真 summaries.json 里 RX 10.7 星成了星数最高），另起一句标明不算数。
    const real = passed.filter((play) => !assistedMods(play.mods));
    const assisted = passed.filter((play) => assistedMods(play.mods));
    const best = [...real].sort((a, b) => (b.pp || 0) - (a.pp || 0) || rankOrder(a.rank) - rankOrder(b.rank) || b.acc - a.acc)[0];
    const top = [...real].sort((a, b) => b.stars - a.stars || b.acc - a.acc)[0];
    if (best) add(`${best === top ? '打得最好、也是星数最高的一把是' : `打得最好的一把${best.pp > 0 ? '（pp 最高）' : ''}是`}${headOf(best)}：${rankLabel(best.rank) || '?'}，准确率 ${best.acc}%，${playFc(best)}${best.pp > 0 ? `，${best.pp}pp` : ''}。`, true);
    if (top && top !== best) add(`星数最高的一把是${headOf(top)}：${rankLabel(top.rank) || '?'}，${playFc(top)}。`);
    const fcs = real.filter((play) => play.fullCombo && play !== best && play !== top);
    if (fcs.length) add(`还全连了${fcs.slice(0, 2).map(nameOf).join('、')}${fcs.length > 2 ? ` 等 ${fcs.length} 把` : ''}。`);
    // 开着 EZ 打完的另记一笔，免得因为星数低被上面那句盖掉。
    const ez = real.find((play) => play !== best && play !== top && hasMod(play.mods, 'EZ'));
    if (ez) add(`还开着 EZ 打完了${headOf(ez)}。`);
    if (assisted.length) {
      const codes = [...new Set(assisted.map((play) => assistedMods(play.mods)))].join(' / ');
      // 只有辅助 mod 打完的：这句就是主要的，一定留
      add(`${real.length ? '另外' : '只'}开着 ${codes} 打完了${nameOf(assisted[0])}${assisted.length > 1 ? ` 等 ${assisted.length} 把` : ''}（${codes} 是辅助 mod，星数和成绩都不算数）。`, !real.length);
    }
    // 差一点就打完的失败（九成以上）记一笔
    const close = [...fails].filter((play) => !assistedMods(play.mods)).sort((a, b) => (b.progress || 0) - (a.progress || 0))[0];
    if (close && close.progress >= 0.9) add(`${nameOf(close)}打到 ${percent(close.progress)} 失败了，差一点打完。`);
    const stuck = [...plays].sort((a, b) => b.retries - a.retries)[0];
    // 重开最多的那张：带上哪个难度、最后打没打过（2026-11-30：原来只写「重开了 9 次」，会被说成「9 次才打过」，其实那个难度没过，打过的是另一个难度）
    if (stuck && stuck.retries >= 5) {
      const same = plays.filter((play) => play.title === stuck.title && play.version === stuck.version);
      const won = same.filter((play) => play.result === 'finish').at(-1);
      const far = Math.max(...same.map((play) => play.progress || 0));
      const other = won ? null : passed.find((play) => play.title === stuck.title && play.version !== stuck.version);
      add(`${headOf(stuck)}重开了 ${stuck.retries} 次，${won ? `这个难度最后打过了（${rankLabel(won.rank) || '?'}）` : `这个难度没打过（最远打到 ${percent(far)}）`}${other?.version ? `；同一首歌的 [${other.version}] 打过了` : ''}。`);
    }
    const size = (text) => Array.from(text).length;
    let used = parts.filter((part) => part.must).reduce((n, part) => n + size(part.text), 0);
    const kept = parts.filter((part) => {
      if (part.must) return true;
      if (used + size(part.text) > SUMMARY_MAX) return false;
      used += size(part.text);
      return true;
    });
    try { return journal.append({ at: now, text: kept.map((part) => part.text).join('') }) !== false; } catch { return false; }
  }

  /** 一条记忆是什么时候的：今天 21:05 / 昨天 03:10 / 8 天前（11-22）。 */
  function memoryAge(at, now) {
    const days = Math.round((Date.parse(dayKey(now)) - Date.parse(dayKey(at))) / 86_400_000);
    const time = new Date(at).toLocaleTimeString('sv-SE').slice(0, 5);
    if (!(days > 0)) return `今天 ${time}`;
    if (days === 1) return `昨天 ${time}`;
    return `${days} 天前（${dayKey(at).slice(5)}）`;
  }

  function personaInfo() {
    try { return persona.info(); } catch { return { name: '小鲸鱼', ownerName: '主人', pronoun: '他', persona: '' }; }
  }

  function buildPrompt(event) {
    const role = personaInfo();
    const p = role.pronoun || '他';
    // 2026-11-30：以前的小结写着「这一场」、提示词里又没有今天的日期，她会把几天前的事说成今天 / 刚才。
    // 现在给上当前时间，每条记忆标上今天 / 昨天 / N 天前（代码算好），旧的「这一场」改成「那一场」。
    const now = d.now();
    const clock = new Date(now).toLocaleString('sv-SE').slice(0, 16);
    let memories = [];
    try { memories = (journal?.recent(3) ?? []).map((item) => `- ${memoryAge(item.at, now)}：${String(item.text).replace(/^【[^】]*】/, '').replace(/这一场/g, '那一场')}`); } catch {}
    // 2026-11-30：超过 MEMORY_MAX 从最早的整条去掉（原来 slice(0, 1400) 截掉的是最新那条的后半）
    while (memories.length > 1 && memories.join('\n').length > MEMORY_MAX) memories.shift();
    const memory = memories.join('\n').slice(0, MEMORY_MAX);
    const during = !END_KINDS.has(event.kind);
    const resting = event.kind === 'break';
    const opening = event.kind === 'start';
    const maxChars = resting || opening ? 30 : during ? 18 : 40;
    // 开局：这是张什么图（core/map-info.js）。有玩家标签就让她先说这个（2026-11-21 用户：开局应该优先报玩家标签的信息；
    // 原来排在 BPM 后面、规则又只说「可以提一两个数」，她总挑 BPM 和星数说，话太长还被截掉）。
    const info = opening ? safe(() => mapInfo.get(event.map), null) : null;
    const hasTags = Boolean(info?.tags?.length);
    const system = [
      `你是「${role.name}」，现在待在${role.ownerName}的电脑桌面上（一只桌宠），正坐在旁边看${p}打 osu!（一个跟着音乐点圈圈的节奏游戏）。`,
      '',
      ...(role.persona ? ['【人设（你就是这个人）】', String(role.persona).slice(0, 3200), ''] : []),
      `现在是 ${clock}。`,
      ...(memory ? [`【以前几场你看${p}打的（都已结束，不是现在这一场；提到时照前面标的时间说，越早的记得越模糊）】`, memory, ''] : ['']),
      '【这次说话的规则】',
      `- 只说一句，不超过 ${maxChars} 个字。${opening ? `这一把刚开始（还在前奏），像开局前那样点评一句这张图：快不快、难不难、你觉得${p}打不打得动。` : resting ? `现在是休息段，${p}手和眼睛都闲着，可以像中场那样点评一句。` : during ? `${p}正在打，手和眼睛都忙着，所以要特别短，像旁边的人随口蹦出来的一声。` : '这一把结束了，可以正常说一句。'}`,
      `- 像真的在看${p}打：可以夸、可以损、可以心疼、可以起哄，按你的性格来；不要每次都夸。`,
      opening && hasTags
        ? '- 先说这是张什么图：照「玩家给这张图打的标签」挑最有代表性的一两个，用中文说法说（比如「alt 图」「跳图」「断开的串」），再带一句你的看法；BPM、星数这些数最多顺带提一个，也可以不提。'
        : opening
        ? '- 可以提一两个数（比如 BPM、星数、AR），再带一句你的看法；不要把所有数都念一遍。'
        : resting
        ? '- 可以报一两个数（比如出了多少个 100、现在准确率），再带一句你的看法；不要把所有数都念一遍。'
        : '- 不要念数据流水账（不要把准确率、连击数一个个报一遍），最多提一个数。',
      // 2026-11-30：这一行每次都发，只留通用的规矩；RX / AP、SD / PF、组队赛、打到一半的 pp、HD / HT 的星数，事件那句话里自己会说
      '- 不懂的术语别硬用。知道这些就够了：miss 是没点到；100 / 50 是点到了但不够准；全连（FC）是从头到尾连击没断过（没有 miss、没有滑条断），漏接几个滑条尾也算，很厉害；miss 0 不等于全连（滑条断不算 miss，但会断连）；评级从高到低是 SS、S、A、B、C、D，银S / 银SS 就是开了 HD 或 FL 拿的 S / SS，和 S / SS 同一档；SS 要 100% 准确率，出过一个 100 / 50 / miss 就不可能 SS 了，别说「稳住就能 SS」；有 miss 最高 A；S 要没有 miss、300 占九成以上、50 不超过 1%，0 miss 不等于 S；stable 的评级看的是 300 占的比例，不是准确率（lazer 主要看准确率），别从准确率推评级；打的过程中给你的「按现在的判定是 X」、能不能 SS、全连还在不在，照着说；星数越高越难，给你的星数、BPM、AR 都已经算上 mod；BPM 是谱面的节拍快慢，不等于连着点的速度；AR 是圈出现得多快，CS 是圈的大小，快慢已经判断好了，别自己换算；pp 是表现分，越高越好；mp 是多人房，名次只按分数算，别自己断定谁赢了。',
      // 2026-11-20 用户纠正：「EZ mod 是增加难度的不是降低难度的，ar10 以下 ar 越低谱面越难，ar10 以上才是越高越难」。
      `- 关于难度别想当然：AR 不是越低越简单——AR ${AR_PIVOT} 以下是越低越难（圈在屏幕上留得久、挤在一起，更难读），AR ${AR_PIVOT} 以上才是越高越难。EZ 这个 mod 名字叫「简单」，实际是增加难度的（它把 AR 压低，更难读）：开了 EZ 别说成「降难度」「变简单了」，EZ 会把星数算低，别拿星数说它简单。`,
      // 2026-11-19 真机：5.91 星被写成「五倍九硬开 DT」——模型自己把数字改写成汉字写歪了。念出来时会把数字转成读音，这里不用它管。
      '- 提到数字时照上面给的阿拉伯数字写（比如 5.91 星、240 BPM、98.2%），不要改写成汉字，也不要自己换算。',
      // 2026-11-20 真机：气泡里是「啊 998 断了」，用户：「应该是 998 combo 断了，不是九九八断了」——字数紧时模型把单位省了。
      '- 数字后面一定带上它是什么（998 combo、6 个 miss、5.91 星、300pp；单说 100、50、300 是判定），不要光说一个数：「998 断了」听的人不知道是什么断了，要说「998 combo 断了」。',
      '- 不要写动作、旁白、括号、表情符号以外的修饰；不要加引号；不要以自己的名字开头。',
      `- 绝不要提 AI / 模型 / 提示词 / 数据 / 工具 / 读内存；你就是在看${p}的屏幕。`,
      ...(recentLines.length ? ['', '你这一场已经说过这些了，别重复同样的话：', ...recentLines.slice(-4).map((line) => `- ${line}`)] : []),
    ].join('\n');
    const user = `${describeEvent(event, { pronoun: p, rulers: fullConfig().rulers, mapInfo: info })}\n\n对${p}说一句。`;
    return { system, user, maxChars };
  }

  function shape(raw, maxChars) {
    let line = String(raw ?? '').split('\n').map((part) => part.trim()).filter(Boolean)[0] ?? '';
    line = line.replace(/^["“「『]+|["”」』]+$/g, '').replace(/[（(][^（()）]{0,30}[)）]/g, '').trim();
    const name = personaInfo().name;
    if (name && line.startsWith(name)) line = line.slice(name.length).replace(/^[\s:：，,]+/, '');
    const chars = Array.from(line);
    // 上限留一点余量：模型多写两三个字不值得截成半句。
    if (chars.length <= maxChars + 8) return line;
    // 真的太长：在上限以内最后一个标点那里收住，不截成半句（2026-11-21 真机：「……不过有 240 …」截在数字中间）；
    // 前面太短（不到上限的一半）才硬截
    const head = chars.slice(0, maxChars + 6);
    let cut = -1;
    for (let i = head.length - 1; i >= Math.floor(maxChars / 2); i -= 1) if ('，。！？!?；;…~～、,'.includes(head[i])) { cut = i; break; }
    if (cut >= 0) return head.slice(0, cut).join('').replace(/[，、,；;\s]+$/, '') + (/[。！？!?…~～]/.test(head[cut]) ? head[cut] : '');
    return `${head.join('')}…`;
  }

  /**
   * 记一笔「这件事没说，因为……」：内存里留最近 12 条（设置窗口看），日志里也写一行（带当时的成绩）。
   * 回放、刚开打就退出这种不值得提的不记（开局 / 一局结束那两行已经写了）。
   * line：写好了但没说出去的那句（写的几秒里打到了难段前后）。
   */
  function noteSkip(event, reason, now, line = '') {
    if (reason === 'replay' || reason === 'quit-early' || reason === 'retry-not-marked' || reason === 'pose-only') return;
    skipped = [...skipped, { at: now, kind: event.kind, reason, why: SKIP_TEXT[reason] || reason, lostCombo: event.lostCombo ?? null, maxCombo: event.map?.maxCombo ?? null, sliderBreak: event.sliderBreak === true }].slice(-12);
    log(`[osu] 没说（${kindLabelOf(event)}）：${SKIP_TEXT[reason] || reason}${line ? `，写好的这句没说：${line}` : ''}｜${contextOf(event)}`);
  }

  /** 这个事件要不要说。返回 null 表示说；否则是不说的原因。 */
  function gate(event, wcfg, now) {
    if (event.replay) return 'replay';
    // 休息段结束只用来换姿势（放下水杯），不说话。
    if (event.kind === 'break-end') return 'pose-only';
    const ending = END_KINDS.has(event.kind);
    if (!ending && !wcfg.midPlay) return 'mid-play-off';
    if (event.kind === 'quit' && !(event.progress >= 0.3)) return 'quit-early';
    if (event.kind === 'retry' && !RETRY_MARKS.has(event.retries)) return 'retry-not-marked';
    // 全连没了的那一断不看长短（下限 50 已经在识别时卡过了）。
    if (event.kind === 'combo-break' && !event.fcLost && !bigEnough(event.lostCombo, event.map?.maxCombo, 50)) return 'combo-break-small';
    if (event.kind === 'combo' && !bigEnough(event.mark, event.map?.maxCombo, 100)) return 'combo-mark-small';
    // 休息段是打图中最适合说话的时候：不占每首的那几句名额、间隔也短，但一首最多说两次。
    if (event.kind === 'break') {
      if (song.breakSaid >= BREAK_MAX_PER_SONG) return 'break-max';
    } else if (event.kind === 'start') {
      // 开局那一句每张图都说（不占每首的名额）；同一张图十分钟内又进来就不再说一遍。
      if (openedRecently(event, now)) return 'start-same-map';
    } else if (!ending && song.said >= wcfg.perSongMax) return 'per-song-max';
    // 难段前后（难段预告开着时）：打图中途的点评先别说。
    if (!ending && event.kind !== 'start' && event.kind !== 'break' && safe(() => headsUp.quiet(now), false)) return 'heads-up-quiet';
    // 结束那一句一定说，不看间隔（2026-11-30：断连那句刚说完几秒就失败 / 打完，原来这句会被当成「太密了」丢掉）。
    // 模型写这一句本来就要几秒，和上一句自然隔开；上一句还在写时结束的事也是排着、说完马上接着说。
    const gap = event.kind === 'start' ? 6000 : event.kind === 'break' ? BREAK_GAP_MS : wcfg.minGapSec * 1000;
    if (!ending && now - lastSaidAt < gap) return 'too-soon';
    if (saidToday(now) >= wcfg.dailyLimit) return 'daily-limit';
    return null;
  }

  const petVisible = () => { try { return pet?.status?.().visible === true; } catch { return false; } };
  // OBS 里的角色装好了（tosu counter），而且 state.json 写得进去：气泡也会出在那里。
  const counterShowing = () => { try { const s = counter?.status?.(); return s?.enabled === true && s?.installed === true && s?.lastError?.code !== 'osu.counter-write'; } catch { return false; } };
  // 「念出来」开着而且语音配好了（没填 Key 时开着也念不出来）。
  const voiceReady = (wcfg) => { if (!wcfg.voice) return false; if (!tts) return true; try { return tts.ready?.()?.ok !== false; } catch { return false; } };
  // 刚启动时还没找过 tosu（不知道 static 文件夹在哪），installed 一直是 false：气泡模式只靠 OBS 的话先找一次，别把开局那句丢掉。
  async function locateCounter() {
    try {
      const s = counter?.status?.();
      if (s?.enabled === true && !s.dir) await counter.sync();
    } catch {}
  }

  /**
   * 说之前先看说了有没有人看得见 / 听得见；不行就抛（不调模型）。
   * 气泡：桌面角色、OBS 里的角色，哪边显示着就在哪边冒；两边都没有但开了「念出来」也照说（只出声）。
   * 2026-11-20 用户：直播 / 录制只用 OBS 那份，把桌面角色藏了，结果 OBS 里一句都没有——原来桌面角色藏着就整句不说。
   */
  function preflight(wcfg) {
    outputCheck(wcfg);
    const state = llm.ready();
    if (!state.ok) throw codedError(state.code, state.error, state.hint);
  }

  /** 字 / 声音有没有地方出（不看模型）：直播间照念的那几句不调模型，只看这个。 */
  function outputCheck(wcfg) {
    if (wcfg.output === 'bubble' && !petVisible() && !counterShowing() && !voiceReady(wcfg)) {
      if (!pet) throw codedError('osu.pet-unavailable', '「怎么说」选了气泡，但桌面角色没有开，OBS 里的角色也没装好', '在设置「角色」里打开桌面角色，或者看「OBS」那一块把角色装进 tosu；也可以把「怎么说」改成字幕。');
      // 桌面角色出不来是因为没有能用的皮肤（skin.*）：说真正的原因，不说「藏着、点显示角色」（复核：那个开关本来就开着）。
      const petError = (() => { try { return pet.status?.().lastError; } catch { return null; } })();
      if (String(petError?.code || '').startsWith('skin.')) throw codedError(petError.code, `「怎么说」选了气泡，但桌面角色出不来：${petError.error}`, petError.hint || '在设置「角色」里选一套皮肤。');
      throw codedError('osu.pet-hidden', '「怎么说」选了气泡，但桌面角色现在藏着，OBS 里的角色也没装好', '托盘菜单里点「显示角色」，或看设置「OBS」那一块把角色装进 tosu；也可以打开「念出来」，或者把「怎么说」改成字幕。');
    }
    if (wcfg.output === 'none' && !wcfg.voice) throw codedError('osu.no-output', '「怎么说」选了不显示字幕，又没开「念出来」，她说了你也听不到', '打开「念出来」；或者把「怎么说」改回字幕 / 气泡。');
  }

  function recordUsage(result, now) {
    const day = dayKey(now);
    if (usage.day !== day) Object.assign(usage, { day, calls: 0, input: 0, output: 0 });
    usage.calls += 1;
    usage.input += Number(result?.usage?.input) || 0;
    usage.output += Number(result?.usage?.output) || 0;
  }

  async function synthesizeVoice(line, wcfg) {
    if (!wcfg.voice) return { voice: null, failure: null };
    if (!tts) return { voice: null, failure: '没有配置语音合成' };
    try {
      let timer;
      const result = await Promise.race([
        tts.synthesize(line),
        new Promise((resolve) => { timer = setTimeout(() => resolve({ timeout: true }), VOICE_WAIT_MS); timer.unref?.(); }),
      ]);
      clearTimeout(timer);
      if (result?.timeout) return { voice: null, failure: `等了 ${VOICE_WAIT_MS / 1000} 秒还没合成出来` };
      if (result?.bytes?.length) return { voice: { bytes: result.bytes, durationMs: Number(result.durationMs) || 0 }, failure: null };
      return { voice: null, failure: '合成出来的音频是空的' };
    } catch (error) {
      return { voice: null, failure: `${String(error?.message ?? error)}${error?.code ? `（${error.code}）` : ''}` };
    }
  }

  /**
   * 把写好的一句话送出去（游戏点评和直播间那几句共用）：合成声音 → 字幕 / 气泡 / OBS 里的角色 / 张嘴。
   *   check(now, timing)：声音合成好、要出来之前再看一眼还说不说，返回不说的原因（自己写日志）；游戏那边用来丢过时的话、躲难段。
   *   chat：这句是直播间的（之后的游戏那句会等它念完）。
   * 返回 { ok:true, voice, now, talkMs } 或 { ok:false, reason, error? }（error：要挂到「上一次没说成」上的那个错）；
   * 两种都带 ttsMs / ttsFail（日志用；没开「念出来」时是 null）。说出去了就记下嘴什么时候空出来（mouthFreeAt）。
   */
  async function deliver(line, wcfg, { tag = '[osu]', label = '', forLog = (text) => text, check = null, chat = false } = {}) {
    // 念出来：合成不出来（没配 / 超时 / 报错）就只出字，不为了声音把这句话丢掉。
    const ttsStart = d.now();
    const { voice, failure } = await synthesizeVoice(line, wcfg);
    const timing = wcfg.voice ? { ttsMs: d.now() - ttsStart, ttsFail: failure } : { ttsMs: null, ttsFail: null };
    // 字有没有地方显示：字幕；或者气泡模式下桌面 / OBS 里有一个角色看得见。
    const shown = wcfg.output === 'subtitle' || (wcfg.output === 'bubble' && (petVisible() || counterShowing()));
    const lostHint = wcfg.output === 'none' ? '「不显示字幕」时没声音这句就没了。' : '桌面角色藏着、OBS 里的角色也没装好，没声音这句就没了。';
    voiceError = failure
      ? { code: 'osu.voice-failed', error: `这一句没念出来：${failure.slice(0, 160)}`, hint: `${shown ? '字照常显示。' : lostHint}到设置「语音」里点「试听」看能不能出声。`, at: new Date(d.now()).toISOString() }
      : (wcfg.voice ? null : voiceError);
    // 没合成出声音，字又没地方显示（不出字；或者气泡模式下桌面和 OBS 的角色都看不见）：这句话没法让你知道，算没说。
    if (!voice && !shown) {
      const error = voiceError ? { ...voiceError } : { code: 'osu.voice-failed', error: '这一句没念出来', hint: '到设置「语音」里点「试听」看能不能出声。', at: new Date(d.now()).toISOString() };
      log(`${tag} 没说成（${label}，${error.code}，字没地方显示又没声音）：${forLog(line)}`);
      return { ok: false, reason: 'no-voice', error, ...timing };
    }
    // 游戏那句：直播间那句还在念就先等它念完（最多 CHAT_FINISH_WAIT_MS），overlay.say 会把正在放的声音停掉；过时 / 难段在等完后再看
    if (!chat && mouthKind === 'chat') {
      const waitMs = Math.min(mouthFreeAt - d.now(), CHAT_FINISH_WAIT_MS);
      if (waitMs > 0) await d.sleep(waitMs);
    }
    const now = d.now();
    const stop = check ? check(now, timing) : null;
    if (stop) return { ok: false, reason: stop, ...timing };
    const chars = Array.from(line).length;
    const talkMs = Math.round(voice && voice.durationMs > 0 ? voice.durationMs : talkMsFor(line));
    // 嘴怎么动：有声音按声音的响度，没有就按字数假装说（皮肤有张嘴图时用得上，没有的皮肤忽略它）。
    const mouth = (voice && mouthTrackFromWav(voice.bytes)) || mouthTrackFromText(line, talkMs);
    // 字幕留多久：有语音就等它念完（时长只当保险）；没有就按字数算，像视频字幕那样一闪而过但读得完。
    const subtitleMs = voice ? (voice.durationMs > 0 ? voice.durationMs + 2000 : 15_000) : Math.min(7000, Math.max(2600, 1400 + chars * 210));
    // 本地字幕窗口：出字幕；不出字（气泡 / 只念）时也由它放声音（透明、点不到，看不见）。
    if (wcfg.output === 'subtitle' || voice) overlay.say({ text: line, audio: voice?.bytes ?? null, ms: subtitleMs, hidden: wcfg.output !== 'subtitle' });
    // 桌面角色：显示着就跟着张嘴；气泡模式在她头顶冒气泡。
    let onDesktop = false;
    try { if (petVisible()) onDesktop = pet.speak({ text: line, durationMs: talkMs, bubble: wcfg.output === 'bubble', mouth }) !== false; } catch {}
    // OBS 里的角色（tosu counter）：同一句话同步张嘴 + 气泡 / 字幕。
    let onObs = false;
    try { onObs = counter?.say({ text: line, durationMs: talkMs, mouth }) === true; } catch {}
    // 气泡模式、没声音：桌面和 OBS 两边都没显示出来（比如 state.json 刚好写不进去），这句就没人知道，算没说。
    if (wcfg.output === 'bubble' && !voice && !onDesktop && !onObs) {
      const counterError = safe(() => counter?.status?.().lastError, null);
      const error = counterError?.code ? { ...counterError, at: new Date(d.now()).toISOString() } : { code: 'osu.bubble-nowhere', error: '这一句气泡哪边都没显示出来', hint: '看设置「角色」和「OBS」那两块的提示。', at: new Date(d.now()).toISOString() };
      delete error.ok;
      log(`${tag} 没说成（${label}，${error.code}，气泡哪边都没显示出来）：${forLog(line)}`);
      return { ok: false, reason: error.code, error, ...timing };
    }
    // 嘴什么时候空出来（直播间那几句要等上一句——游戏的或者直播间的——念完才说，见 chatVoice）
    mouthFreeAt = Math.max(mouthFreeAt, now + talkMs);
    mouthKind = chat ? 'chat' : 'game';
    return { ok: true, voice, now, talkMs, ...timing };
  }

  /** 记进「她最近说的」（plays.json 里留最近 100 句，声音在内存里留最近 20 句）。 */
  function recordLine(entry, voice) {
    lineSeq += 1;
    const id = `${entry.at.toString(36)}-${lineSeq}`;
    store.lines = [...store.lines, { id, ...entry }].slice(-LINES_KEEP);
    if (voice) {
      voices.set(id, { bytes: voice.bytes, durationMs: voice.durationMs, text: entry.text });
      while (voices.size > VOICES_KEEP) voices.delete(voices.keys().next().value);
    }
    return id;
  }

  async function say(event, wcfg) {
    const startedAt = d.now();
    const seqAtStart = endSeq;
    const during = !END_KINDS.has(event.kind);
    const kindLabel = kindLabelOf(event);
    // 日志里「当时」那一行：这件事、当时的成绩、从事件到说出来过了多久、模型和语音各用了多久（2026-11-23 用户要的）
    let result = null;
    let llmMs = null;
    let ttsMs = null;
    let ttsFail = null;
    const logWhen = (extra = {}) => log(`[osu]   当时：${[contextOf(event), timingOf({ eventAt: event.at, saidAt: d.now(), llmMs, ttsMs, ttsFail, model: result?.model, input: result?.usage?.input, output: result?.usage?.output, ...extra })].filter(Boolean).join('｜')}`);
    // 多人房超人 / 被超时模型拿到了对方的名字，写出来的话里可能带着：进日志前换成「对方」（日志里不写别人的名字）
    const forLog = (text) => hideNames(text, event.names);
    saying = event;
    try {
      if (wcfg.output === 'bubble' && !petVisible() && !counterShowing()) await locateCounter();
      preflight(wcfg);
      const prompt = buildPrompt(event);
      const llmStart = d.now();
      result = await llm.complete({ system: prompt.system, user: prompt.user, maxTokens: 200 });
      llmMs = d.now() - llmStart;
      recordUsage(result, d.now());
      const line = unitizeCombo(shape(result.text, prompt.maxChars), event);
      if (!line) {
        log(`[osu] 没说成（${kindLabel}）：模型回的话整理后是空的（原话：${JSON.stringify(forLog(String(result.text).slice(0, 80)))}）`);
        logWhen({ dropped: true });
        return { ok: false, reason: 'empty' };
      }
      // 送出去：合成声音、出字幕 / 气泡 / OBS、张嘴（和直播间那几句共用，见 deliver）。
      // 声音合成好、要出来之前再看一眼：过时了、打到难段前后了就不说。
      const sent = await deliver(line, wcfg, {
        label: kindLabel,
        forLog,
        check: (now, timing) => {
          ({ ttsMs, ttsFail } = timing);
          // 打图中的话过时了就不说：模型或语音合成慢了，或者这一把已经结束了。要念出来时多给几秒。
          const staleMs = wcfg.voice ? STALE_VOICE_MS : STALE_MS;
          if (during && (now - startedAt > staleMs || endSeq !== seqAtStart)) {
            const why = endSeq !== seqAtStart ? '写好时这一把已经结束了' : `写了 ${seconds(now - startedAt)}，超过 ${staleMs / 1000} 秒就过时了`;
            log(`[osu] 没说成（${kindLabel}）：${why}，丢掉：${forLog(line)}`);
            logWhen({ dropped: true });
            return 'stale';
          }
          // 写这一句的几秒里打到了难段前后（难段预告开着）：不说了，免得撞上提示音、或者在难的地方插嘴（复核发现：闸门那一刻还不在，写完时已经在了）。
          // 开局和休息段那两句和闸门一样不压。
          if (during && event.kind !== 'start' && event.kind !== 'break' && safe(() => headsUp.quiet(now), false)) { noteSkip(event, 'heads-up-quiet', now, forLog(line)); return 'heads-up-quiet'; }
          return null;
        },
      });
      ({ ttsMs, ttsFail } = sent);
      if (!sent.ok) {
        if (sent.error) { lastError = sent.error; logWhen({ dropped: true }); }
        return { ok: false, reason: sent.reason };
      }
      const { voice, now } = sent;
      lastSaidAt = now;
      if (event.kind === 'break') song.breakSaid += 1;
      else if (event.kind === 'start') opened.set(`${event.map.title}|${event.map.version}`, now);
      else if (during) song.said += 1;
      store.said[dayKey(now)] = saidToday(now) + 1;
      recentLines = [...recentLines, line].slice(-8);
      lastComment = { at: now, kind: event.kind, ...(event.test ? { test: true } : {}), text: line, voiced: Boolean(voice) };
      // 每一句都记进日志（只在本机）：别人的桌宠说话不对劲时，让他把 osu-pet.log 发过来就能看到她说了什么。
      // 整理过（截短、换写法）的话后面带上模型原话
      const raw = String(result.text).trim();
      log(`[osu] 说了（${kindLabel}${voice ? '，念了' : ''}）：${forLog(line)}${raw && raw !== line ? `（模型原话：${forLog(raw.slice(0, 80))}）` : ''}`);
      logWhen();
      // 「她最近说的」（设置窗口的二级页，2026-11-27：「有的时候说怪话我没听清」）：字和当时的成绩存下来，声音在内存里留最近 20 句
      recordLine({
        at: now, kind: event.kind, ...(event.test ? { test: true } : {}), text: line, ...(raw && raw !== line ? { raw: raw.slice(0, 200) } : {}),
        voiced: Boolean(voice), map: event.test ? '' : mapName(event), detail: event.test ? '用一把假成绩试的' : detailOf(event), stats: event.test ? '' : statsOf(event),
      }, voice);
      lastError = null;
      persist();
      return { ok: true, text: line };
    } catch (error) {
      lastError = { ...failureOf(error, '看日志里 [osu] 开头的行。'), at: new Date(d.now()).toISOString() };
      delete lastError.ok;
      log(`[osu] 没说成（${kindLabel}，${lastError.code}）：${lastError.error}`);
      try { logWhen({ dropped: true }); } catch {}
      return { ok: false, reason: lastError.code };
    } finally {
      saying = null;
    }
  }

  async function drain(wcfg) {
    if (busy) return;
    busy = true;
    try {
      while (pendingEnd) {
        const event = pendingEnd;
        pendingEnd = null;
        await say(event, wcfg);
      }
    } finally {
      busy = false;
    }
  }

  /** 把时刻和「在不在打图」告诉桌面角色和 OBS 页面（没有这两样时什么都不做；出错不影响说话）。 */
  function sendReaction(payload) {
    try { pet?.react?.(payload); } catch (error) { log('[osu] 桌面角色换姿势失败：', String(error?.message ?? error).slice(0, 120)); }
    try { counter?.react?.(payload); } catch (error) { log('[osu] OBS 页面换姿势失败：', String(error?.message ?? error).slice(0, 120)); }
  }

  function react(event, now) {
    const moment = momentOf(event);
    const next = playingAfter(event);
    const changed = next !== null && next !== playing;
    if (changed) playing = next;
    if (!moment && !changed) return;
    lastPlayBeat = now;
    sendReaction({ moment, playing });
  }

  /** 不是由事件带来的「不打了」：tosu 断了、功能关了、程序退出、对局悄悄没了（osu! 被关掉）。 */
  function setPlaying(on, now = d.now()) {
    if (playing === on) return;
    playing = on;
    lastPlayBeat = now;
    sendReaction({ moment: null, playing });
  }

  /** 处理一个事件（测试直接调）。返回做了什么。 */
  async function handleEvent(event, wcfg = watchOf()) {
    const now = d.now();
    if (event.kind === 'start' || event.kind === 'retry') {
      const key = `${event.map.title}|${event.map.version}`;
      if (song.key !== key) song = { key, said: 0, breakSaid: 0 };
    }
    // 重开也结束了上一把：上一把里还在写的那句（断连之类）写好了也不说（2026-11-30：原来会在新的一把开头冒出来）。
    if (END_KINDS.has(event.kind) || event.kind === 'retry') endSeq += 1;
    if (END_KINDS.has(event.kind) && !event.replay && (event.kind !== 'quit' || event.progress >= 0.1)) recordPlay(event);
    // 每一局的开头和结尾各一行：日志能一局一局地读（2026-11-23 用户要的）
    if (event.kind === 'start') log(`[osu] 开局：${startLine(event)}`);
    else if (event.kind === 'retry') log(`[osu] 重开：${detailOf(event)}｜${startLine({ ...event, retries: 0 })}`);
    else if (END_KINDS.has(event.kind)) log(`[osu] 一局结束：${contextOf(event)}${event.replay ? '｜回放 / 观战' : ''}`);
    // 先换姿势、再过说话的闸门：断连了就该露出「呜哇」的样子，哪怕这一下她没说话。
    react(event, now);
    const reason = gate(event, wcfg, now);
    if (reason) {
      noteSkip(event, reason, now);
      return { said: false, reason };
    }
    if (busy) {
      // 正在写上一句：打图中的事就算了；结束的事排着（只留最新的一个）。
      // 重开也排着：正在写的那句是上一把的，写好也会丢掉，不能让它把重开那句挤掉（2026-11-30）。
      // 但不顶掉排着的结束事件；正在写的是结束那句（比如失败画面上点重开）也不排，那句已经在说这一把了。
      const queue = END_KINDS.has(event.kind) || (event.kind === 'retry' && !pendingEnd && !END_KINDS.has(saying?.kind));
      if (!queue) { noteSkip(event, 'busy', now); return { said: false, reason: 'busy' }; }
      if (pendingEnd) noteSkip(pendingEnd, 'replaced', now);
      pendingEnd = event;
      log(`[osu] 排着（${kindLabelOf(event)}）：她正在说上一句，说完接着说`);
      return { said: false, reason: 'queued' };
    }
    busy = true;
    let result;
    try { result = await say(event, wcfg); } finally { busy = false; }
    if (pendingEnd) void drain(wcfg);
    return result.ok ? { said: true, text: result.text } : { said: false, reason: result.reason };
  }

  // 脚下的 pp 地台环开着没有（最后发的是不是 on）：tosu 断了、关掉看 osu!、程序停了、很久没数据时收起来
  // （复核发现：原来只在收到非打图的帧时才收，打到一半关掉 osu! 环就一直挂在桌面上）
  let hudShown = false;
  function sendHud(data) {
    if (!pet?.hud) return;
    hudShown = data.on === true;
    try { pet.hud(data); } catch {}
  }
  function hideHud() { if (hudShown) sendHud({ on: false }); }

  /** 喂一帧 tosu 的数据（测试直接调）。 */
  function handleFrame(raw, wcfg = watchOf()) {
    const now = d.now();
    lastFrameAt = now;
    const snap = normalizeSnapshot(raw);
    // 难段预告每一帧都看（时间要准），出错不影响别的。
    try { headsUp.onFrame(snap, tracker.current(), now); } catch (error) { log('[heads-up] 出错：', String(error?.message ?? error).slice(0, 120)); }
    try { mapInfo.onFrame(snap, now); } catch (error) { log('[map-info] 出错：', String(error?.message ?? error).slice(0, 120)); }
    // 脚下的 pp 地台环（桌面角色，2026-11-21）：每一帧给，桌面窗口那边一样就不重发
    if (snap) sendHud({ on: snap.state === 'play', pp: snap.play.pp, fc: snap.play.ppFc, n100: snap.play.n100, n50: snap.play.n50, miss: snap.play.miss, progress: progressOf(snap.map) });
    // 环上的难度带（2026-11-21）：tosu 的难度曲线按进度压成一圈；选歌 / 打图时才算（菜单里 tosu 的曲线可能还是别的图的）
    if (snap && pet?.hudCurve && (snap.state === 'play' || snap.state === 'select' || snap.state === 'multi')) {
      try { pet.hudCurve(curveFromGraph(snap.graph, { first: snap.map.timeFirst, last: snap.map.timeLast, rate: snap.map.rate })); } catch {}
    }
    if (now - lastHandledAt < FRAME_GAP_MS) return [];
    lastHandledAt = now;
    const events = tracker.feed(snap, now);
    for (const event of events) void handleEvent(event, wcfg).catch((error) => log('[osu] 处理事件失败：', String(error?.message ?? error).slice(0, 120)));
    // 「打图中」以 tracker 为准：tosu 断了又连上、功能关了又开、osu! 卡住又恢复时，这一把还在 tracker 里，但没有新的开局事件。
    // 有帧进来、tracker 里有一把正在打（不是回放）就补上 play-on。结束事件在上面已经同步处理过，那时 current() 是 null。
    const cur = tracker.current();
    if (!playing && cur && !cur.replay) setPlaying(true, now);
    return events;
  }

  function disconnect() {
    connected = false;
    connectedUrl = '';
    const old = socket;
    socket = null;
    try { old?.close(); } catch {}
  }

  function scheduleReconnect(delayMs) {
    if (stopped || reconnectTimer) return;
    reconnectTimer = setTimeout(() => { reconnectTimer = null; sync(); }, delayMs);
    reconnectTimer.unref?.();
  }

  const TOSU_HINT = '先打开 tosu.exe（没装的话到 github.com/tosuapp/tosu 的发布页下载），并且让 osu! 开着。它开着的时候这里会自动连上。';

  function connect(wcfg) {
    let ws;
    try {
      ws = d.connect(wcfg.url);
    } catch {
      connectError = failureOf(codedError('osu.tosu-offline', '连不上 tosu', TOSU_HINT));
      scheduleReconnect(10_000);
      return;
    }
    socket = ws;
    connectedUrl = wcfg.url;
    ws.addEventListener('open', () => {
      if (socket !== ws) return;
      connected = true; connectError = null; log('[osu] 已连上 tosu');
      // 连上 tosu 时把 OBS 用的页面装进 / 更新到 tosu。失败只记下来，显示在设置窗口上。
      syncCounter(false);
    });
    ws.addEventListener('message', (message) => {
      if (socket !== ws) return;
      let raw = null;
      try { raw = JSON.parse(typeof message.data === 'string' ? message.data : String(message.data)); } catch { return; }
      try { handleFrame(raw); } catch (error) { log('[osu] 处理数据失败：', String(error?.message ?? error).slice(0, 120)); }
    });
    const dropped = () => {
      if (socket !== ws) return;
      const wasConnected = connected;
      disconnect();
      // 打到一半 tosu 断了：没有结束事件，得自己告诉角色「不打了」，不然 OBS 里她会一直停在打图的姿势。
      setPlaying(false);
      hideHud();
      connectError = failureOf(codedError('osu.tosu-offline', wasConnected ? '和 tosu 的连接断了' : '连不上 tosu', TOSU_HINT));
      scheduleReconnect(wasConnected ? 3000 : 10_000);
    };
    ws.addEventListener('close', dropped);
    ws.addEventListener('error', dropped);
  }

  /** 按现在的设置对齐连接状态（开关变了、地址变了都走这里）。 */
  function sync() {
    if (stopped) return;
    let wcfg;
    try { wcfg = watchOf(); } catch { return; }
    const now = d.now();
    if (session.plays.length && now - session.lastAt > SESSION_IDLE_MS) closeSession(now, wcfg);
    if (!wcfg.enabled) {
      if (socket) { disconnect(); closeSession(now, wcfg); log('[osu] 已关闭'); }
      setPlaying(false, now);
      hideHud();
      connectError = null;
      // 只在刚关掉的那一下收字幕窗口：关着时每 5 秒都收一次，会把「让她说一句试试」正在念的那句掐断（2026-11-20 离屏自检发现）。
      if (wasEnabled !== false) overlay.stop();
      wasEnabled = false;
      return;
    }
    wasEnabled = true;
    if (socket && connectedUrl !== wcfg.url) disconnect();
    if (!socket && !reconnectTimer) connect(wcfg);
    // 打图中：对局悄悄没了（osu! 被关掉、tosu 不再推数据）就当不打了；还在打就每 30 秒给 OBS 页面一次心跳——
    // 页面那边 90 秒没收到心跳会自己放下「打图中」，osu-pet 崩了也不会让她一直停在打图的姿势。
    if (playing) {
      if (!connected || !tracker.current() || now - lastFrameAt > 15_000) setPlaying(false, now);
      else if (now - lastPlayBeat > 30_000) { lastPlayBeat = now; try { counter?.react?.({ moment: null, playing: true }); } catch {} }
    }
    // 连着 tosu 时每分钟对一次：换了皮肤、程序更新过，就把 counter 里的皮肤 / 渲染层跟着换掉。
    if (connected && now - lastCounterSync > 60_000) syncCounter(false);
    if (now - lastFrameAt > 15_000) hideHud();
  }

  let lastCounterSync = 0;
  function syncCounter(force) {
    if (!counter) return;
    lastCounterSync = d.now();
    Promise.resolve().then(() => counter.sync({ force })).then((r) => {
      if (r && r.ok === false) log(`[osu] OBS 页面没装进 tosu（${r.code}）`);
    }).catch((error) => log('[osu] 同步 tosu counter 出错：', String(error?.message ?? error).slice(0, 120)));
  }

  function start() {
    if (!stopped) return;
    stopped = false;
    sync();
    configTimer = setInterval(sync, 5000);
    configTimer.unref?.();
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    if (configTimer) clearInterval(configTimer);
    if (reconnectTimer) clearTimeout(reconnectTimer);
    configTimer = null;
    reconnectTimer = null;
    let wcfg = null;
    try { wcfg = watchOf(); } catch {}
    disconnect();
    setPlaying(false);
    hideHud();
    overlay.stop();
    if (wcfg) closeSession(d.now(), wcfg);
  }

  const safe = (fn, fallback) => { try { return fn(); } catch { return fallback; } };

  function status() {
    const now = d.now();
    const cfg = safe(fullConfig, null);
    const wcfg = cfg?.watch ?? { ...DEFAULTS.watch };
    return {
      ok: true,
      watch: wcfg,
      tosu: { connected, url: wcfg.url, lastFrameAt: lastFrameAt || null, error: wcfg.enabled && !connected ? connectError : null },
      llm: safe(() => llm.ready(), { ok: false, code: 'llm.unknown', error: '读不到模型状态', hint: '' }),
      voice: { enabled: wcfg.voice, ready: tts ? safe(() => tts.ready(), null) : null, lastError: wcfg.voice ? voiceError : null },
      overlay: safe(() => overlay.status(), { running: false, lastError: null }),
      pet: pet ? safe(() => pet.status(), null) : null,
      counter: counter ? safe(() => counter.status(), null) : null,
      persona: (() => { const info = personaInfo(); return { name: info.name, ownerName: info.ownerName, pronoun: info.pronoun, personaChars: info.personaChars ?? String(info.persona || '').length }; })(),
      // 很久没收到数据：tosu 连着，但 osu! 可能没开。
      playing: connected && now - lastFrameAt < 5000 ? tracker.current() : null,
      // 角色那边认为「在打图」（打图时专注的姿势、休息段喝水）。
      posePlaying: playing,
      headsUp: safe(() => headsUp.status(), null),
      mapInfo: safe(() => mapInfo.status(), null),
      today: { said: saidToday(now), limit: wcfg.dailyLimit, llmCalls: usage.day === dayKey(now) ? usage.calls : 0, tokens: usage.day === dayKey(now) ? usage.input + usage.output : 0 },
      lastComment,
      // 她最近说的（最新在前）：设置窗口「她最近说的」那一页；canReplay = 声音还在，可以再听一遍
      said: [...store.lines].reverse().map((item) => ({ ...item, canReplay: voices.has(item.id) })),
      // 最近没说的事和原因（最新在前）：「为什么那一下她没反应」直接看这里。
      skipped: [...skipped].reverse(),
      // 「气泡没地方出」的错已经不成立了（桌面角色打开了 / OBS 角色装好了）：不再挂着，免得和新的提示互相矛盾。
      lastError: lastError && BUBBLE_BLOCKED.has(lastError.code) && (petVisible() || counterShowing()) ? null : lastError,
      plays: [...store.items].reverse().slice(0, 12),
      checkedAt: new Date(now).toISOString(),
    };
  }

  /** 设置窗口的操作：test（让她说一句试试）/ counter-sync / clear-plays。完成后返回最新状态。 */
  async function act(body = {}) {
    const action = typeof body?.action === 'string' ? body.action : '';
    let extra = {};
    if (action === 'test') {
      // 用一把假的成绩走完整条链路（过闸除外）：验证「模型写得出 + 显示 / 念得出来」。不记进成绩和小结。
      const event = {
        kind: 'finish', test: true, at: d.now(), replay: false, retries: 0, progress: 1, acc: 97.42, miss: 2, combo: 0, peakCombo: 486, rank: 'A', pp: 0, fullCombo: false,
        mods: '', map: { title: '（试一下）', artist: '', version: 'Insane', stars: 4.8, maxCombo: 812 },
      };
      if (busy) throw codedError('osu.busy', '她正在说上一句', '等几秒再点。');
      busy = true;
      let result;
      try { result = await say(event, watchOf()); } finally { busy = false; }
      // 试的时候正好打完一把：那件结束的事排着，试完接着说（不然要等到下一件事才说，日志里「说完接着说」就不对了）
      if (pendingEnd) void drain(watchOf());
      if (!result.ok) throw codedError(lastError?.code || 'osu.test-failed', lastError?.error || '没说出来', lastError?.hint || '看上面的状态里哪一项不对。');
      extra = { said: result.text };
    } else if (action === 'counter-sync') {
      if (!counter) throw codedError('osu.counter-unavailable', '没有 tosu counter', '这是程序的问题，看日志。');
      const r = await counter.sync({ force: true });
      if (!r.ok) throw codedError(r.code, r.error, r.hint);
      extra = { counterSynced: r };
    } else if (action === 'clear-plays') {
      store = { ...store, items: [] };
      persist();
    } else if (action === 'replay') {
      // 「再听一遍」：把那句存着的声音再放一次（只出声，不重新调模型、不算进今天说的句数）
      const kept = voices.get(String(body.id ?? ''));
      if (!kept) throw codedError('osu.replay-gone', '这句的声音已经没了', '只留着最近 20 句念过的声音，重开程序后也没了；字还在。');
      overlay.say({ text: kept.text, audio: kept.bytes, ms: (kept.durationMs > 0 ? kept.durationMs : 6000) + 1000, hidden: true });
      extra = { replayed: body.id };
    } else if (action === 'clear-said') {
      store = { ...store, lines: [] };
      lastComment = null;
      voices.clear();
      persist();
    } else {
      throw codedError('osu.action-unknown', `不认识的操作：${action || '（空）'}`, '支持 test / counter-sync / clear-plays / replay / clear-said。');
    }
    return { ...status(), ...extra };
  }

  /**
   * 直播间那几句（core/live-chat.js）用的嘴：照原样说一句写好的话（不调模型），走和游戏点评同一条路出去。
   * 游戏点评优先：直播间只在 canSpeak() 时说；它在合成 / 送出时也算 busy，这时来的打图中的事照旧跳过、结束的事排着。
   * 不算进「今天说了几句」、不影响游戏点评的间隔（那是给模型花钱的上限），但会记进「她最近说的」。
   */
  function chatVoice() {
    const enabled = () => safe(() => watchOf().enabled === true, false);
    const canSpeak = () => !busy && d.now() >= mouthFreeAt;
    function phase() {
      const cur = safe(() => tracker.current(), null);
      // 回放 / 观战不算在打；tosu 很久没数据了（osu! 关了、tosu 断了）也不算
      if (!cur || cur.replay || d.now() - lastFrameAt > 15_000) return 'idle';
      return cur.inBreak ? 'break' : 'play';
    }
    const quiet = () => safe(() => headsUp.quiet(d.now()), false) === true;
    async function chatSay({ text, kind = 'chat', detail = '' } = {}) {
      const line = String(text ?? '').trim();
      if (!line) return { ok: false, reason: 'empty' };
      let wcfg;
      try { wcfg = watchOf(); } catch { return { ok: false, reason: 'config' }; }
      if (!wcfg?.enabled) return { ok: false, reason: 'off' };
      if (busy) return { ok: false, reason: 'busy' };
      if (d.now() < mouthFreeAt) return { ok: false, reason: 'talking' };
      busy = true;
      try {
        if (wcfg.output === 'bubble' && !petVisible() && !counterShowing()) await locateCounter();
        try { outputCheck(wcfg); } catch (error) {
          const failure = failureOf(error);
          log(`[live] 没说成（${failure.code}）：${failure.error}`);
          return { ok: false, reason: failure.code };
        }
        const sent = await deliver(line, wcfg, { tag: '[live]', label: '直播间', chat: true });
        if (!sent.ok) return { ok: false, reason: sent.reason };
        const { voice, now } = sent;
        const chatDetail = String(detail ?? '').slice(0, 120);
        // 带上是哪种（弹幕 / 醒目留言 / 礼物……）：总览气泡的「上一句」显示成「回弹幕」「醒目留言」，不是笼统的「直播间」
        lastComment = { at: now, kind: 'chat', chat: String(kind || 'chat').slice(0, 20), text: line, voiced: Boolean(voice) };
        log(`[live] 说了：${line}${chatDetail ? `（${chatDetail}）` : ''}`);
        recordLine({ at: now, kind: 'chat', chat: String(kind || 'chat').slice(0, 20), text: line, voiced: Boolean(voice), map: '', detail: chatDetail, stats: '' }, voice);
        persist();
        return { ok: true, text: line };
      } catch (error) {
        const failure = failureOf(error, '看日志里 [live] 开头的行。');
        log(`[live] 没说成（${failure.code}）：${failure.error}`);
        return { ok: false, reason: failure.code };
      } finally {
        busy = false;
        // 送这一句的时候打完了一把：那件结束的事排着，接着说
        if (pendingEnd) { const next = safe(watchOf, null); if (next) void drain(next); }
      }
    }
    return { enabled, canSpeak, phase, quiet, say: chatSay };
  }

  return { start, stop, status, act, handleFrame, handleEvent, sync, chatVoice };
}
