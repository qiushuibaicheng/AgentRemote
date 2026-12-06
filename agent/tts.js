'use strict';

/**
 * 腾讯云 TTS —— 给手机遥控台把文字合成 mp3。
 * 复用 dsh-tts-qqbot 的同款音色（默认 502001 智小柔，超自然），
 * 但只产出音频 Buffer，不经过 QQ：由 agent 的 /api/tts 回传手机用 <audio> 播放。
 * 密钥从 .env 读（TC_SECRET_ID / TC_SECRET_KEY），不打印明文。
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const HOST = 'tts.tencentcloudapi.com';
const ACTION = 'TextToVoice';
const VERSION = '2019-08-23';
const MAX_CHARS = 140; // 腾讯云单次上限 150 汉字，留余量
/**
 * 单次播放的朗读上限（总字数）。
 * 一次点播放合成几分钟的音频既慢又占带宽，超过就只念前面这些字，
 * 前端会据此提示「已朗读前 N 字」。
 */
const MAX_TOTAL_CHARS = Number(process.env.TTS_MAX_CHARS || 1200);

/**
 * 找一个可用的腾讯云密钥文件。
 * 顺序：项目根目录 .env → 用户主目录 .tts.env。
 * 都找不到就返回第一个，让调用方报「TTS 密钥未配置」（这是预期行为，不影响文字回复）。
 */
function defaultEnvPath() {
  const candidates = [
    path.join(__dirname, '..', '.env'),
    path.join(require('node:os').homedir(), '.tts.env'),
  ];
  for (const p of candidates) {
    try { if (fs.existsSync(p)) return p; } catch (_) {}
  }
  return candidates[0];
}

function loadKeys(envPath) {
  const keys = {};
  try {
    if (!fs.existsSync(envPath)) return keys;
    for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (m && m[2]) keys[m[1]] = m[2];
    }
  } catch (_) {}
  return keys;
}

function signTc3(payload, timestamp, secretId, secretKey) {
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
  const sha256 = s => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
  const hmac = (key, s) => crypto.createHmac('sha256', key).update(s, 'utf8').digest();
  const canonicalHeaders = `content-type:application/json; charset=utf-8\nhost:${HOST}\nx-tc-action:${ACTION.toLowerCase()}\n`;
  const signedHeaders = 'content-type;host;x-tc-action';
  const canonicalRequest = ['POST', '/', '', canonicalHeaders, signedHeaders, sha256(payload)].join('\n');
  const credentialScope = `${date}/tts/tc3_request`;
  const stringToSign = ['TC3-HMAC-SHA256', String(timestamp), credentialScope, sha256(canonicalRequest)].join('\n');
  const kDate = hmac('TC3' + secretKey, date);
  const kService = hmac(kDate, 'tts');
  const kSigning = hmac(kService, 'tc3_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');
  return `TC3-HMAC-SHA256 Credential=${secretId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
}

async function synthesizeOnce(text, opts) {
  const keys = loadKeys(opts.envPath);
  const secretId = keys.TC_SECRET_ID;
  const secretKey = keys.TC_SECRET_KEY;
  if (!secretId || !secretKey) throw new Error('TTS 密钥未配置');
  const body = {
    Text: text,
    SessionId: crypto.randomUUID(),
    VoiceType: opts.voiceType,
    Codec: 'mp3',
    SampleRate: 24000,
    Speed: Number(opts.speed ?? 0),
    Volume: 0,
    ModelType: 1,
  };
  const payload = JSON.stringify(body);
  const ts = Math.floor(Date.now() / 1000);
  const res = await fetch(`https://${HOST}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      Host: HOST,
      'X-TC-Action': ACTION,
      'X-TC-Version': VERSION,
      'X-TC-Timestamp': String(ts),
      'X-TC-Region': 'ap-guangzhou',
      Authorization: signTc3(payload, ts, secretId, secretKey),
    },
    body: payload,
    signal: AbortSignal.timeout(20000),
  });
  const json = await res.json();
  const r = json.Response || {};
  if (r.Error) throw new Error(`腾讯云 TTS 失败: ${r.Error.Code} ${r.Error.Message}`);
  return Buffer.from(r.Audio, 'base64');
}

/**
 * 长文本按标点切段，每段 ≤ MAX_CHARS。
 *
 * 注意：没有标点的长文本（例如一大段英文或一串数字）不会在标点处断开，
 * 必须在「长度达到上限」时强制截断，否则整段超过腾讯云 150 字上限会直接报错。
 */
function splitText(text) {
  const parts = [];
  let buf = '';
  const push = () => {
    const t = buf.trim();
    if (t) parts.push(t);
    buf = '';
  };
  for (const ch of text) {
    // 达到上限就先落一段（无论有没有标点），保证每段都 ≤ MAX_CHARS
    if (buf.length >= MAX_CHARS) push();
    buf += ch;
    if (/[。！？；\n]/.test(ch)) push();
  }
  push();
  return parts.length ? parts : [String(text).slice(0, MAX_CHARS)];
}

/**
 * 合成文字 → mp3 Buffer。
 *
 * 历史坑：早期只合成「第一段」（≤140 字），结果长回复只念了第一句，
 * 而手机端按全文估时长 → 显示 46 秒实际只有 4 秒，用户听到「前几秒没声音、
 * 提前结束」。现在改为**分段合成、按顺序拼接**，把全文都念完。
 *
 * 返回 mp3 Buffer（多段的 mp3 帧直接拼接，绝大多数播放器可顺序解码）。
 * 若调用方只想合一部分，用 opts.limitChars 限制总字数。
 */
async function synthesize(text, opts = {}) {
  const config = {
    // 密钥文件路径按优先级：显式传入 → TTS_ENV 环境变量 → 项目内 .env → 家目录 .env。
    // 不再硬编码某台机器的绝对路径（别人拿到项目也能用）。
    envPath: opts.envPath || process.env.TTS_ENV || defaultEnvPath(),
    voiceType: Number(process.env.TTS_VOICE || opts.voiceType || 502001),
    speed: Number(process.env.TTS_SPEED ?? opts.speed ?? 0),
  };
  const clean = prepareText(String(text || ''), Infinity);
  if (!clean) return null;

  const limit = Number(opts.limitChars || MAX_TOTAL_CHARS);
  // 按标点分段，累加到总字数上限为止（防止一次点播放合成几分钟）
  const segments = [];
  let used = 0;
  for (const seg of splitText(clean)) {
    if (used >= limit) break;
    const piece = String(seg).slice(0, MAX_CHARS);
    segments.push(piece);
    used += piece.length;
  }
  if (!segments.length) return null;

  // 顺序合成并拼接。某一段失败就丢掉这一段继续，
  // 总比整条语音播放不了要好。
  const buffers = [];
  for (const piece of segments) {
    try {
      buffers.push(await synthesizeOnce(piece, config));
    } catch (err) {
      if (!buffers.length) throw err; // 第一段就失败：整体失败
    }
  }
  if (!buffers.length) return null;
  return Buffer.concat(buffers);
}

/**
 * 朗读前的清洗：去掉 Markdown 标记，否则会把 `**` 号也念出来。
 * @param {string} raw 原始文本
 * @param {number} limit 截断字数；传 Infinity 表示不截断（用于统计全文长度）
 */
function prepareText(raw, limit = MAX_TOTAL_CHARS) {
  const cleaned = String(raw || '')
    // 代码块整段跳过：念代码没有意义
    .replace(/```[\s\S]*?```/g, ' ')
    // 行内代码保留内容，去掉反引号
    .replace(/`([^`]*)`/g, '$1')
    // 图片 / 链接：只留文字
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    // 标题/引用/列表的前导符号
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s{0,3}>\s?/gm, '')
    .replace(/^\s{0,3}[-*+]\s+/gm, '')
    .replace(/^\s{0,3}\d+[.)]\s+/gm, '')
    // 表格分隔行
    .replace(/^\s*\|?[\s:|-]+\|[\s:|-]*$/gm, ' ')
    // 强调符号与分隔线
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/^\s*(---+|\*\*\*+)\s*$/gm, ' ')
    // 表情符号：念出来很奇怪
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')
    .replace(/[ \t]+/g, ' ')
    .trim();
  return Number.isFinite(limit) ? cleaned.slice(0, limit) : cleaned;
}

module.exports = { synthesize, splitText, prepareText, loadKeys };
