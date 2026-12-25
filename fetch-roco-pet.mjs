// 从 rocom.vip 的「精灵展示」页下载并解开单个精灵模型包（.rpe → 明文 zip 资源）。
// 用法：node fetch-roco-pet.mjs <精灵名或id> [--out 目录] [--key base64密钥]
// 流程与页面 app.js / lib/pet-package.js 一致：目录 → CDN 下载 → 取密钥 → AES-GCM 解密 → SHA-256 校验 → 解包。
import { webcrypto } from 'node:crypto';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const BASE = 'https://rocom.vip';
const CATALOG_URL = BASE + '/api/pet-viewer/self-export/catalog';

// 解析命令行参数：目标精灵、输出目录、可选的手动密钥
function parseArgs(argv) {
  const args = { query: '', out: '', key: '' };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out') args.out = argv[++i];
    else if (a === '--key') args.key = argv[++i];
    else if (!args.query) args.query = a;
  }
  return args;
}

// 在目录里按名字（精确优先，其次包含）或 id 找精灵条目
function findPet(pets, query) {
  const exact = pets.filter(p => p.name === query || p.id === query);
  if (exact.length) return exact;
  return pets.filter(p => p.name?.includes(query) || p.id?.includes(query));
}

// 取这一包的 32 字节密钥；服务端要求人机验证时提示用户从浏览器复制
async function fetchKey(keyUrl, manualKey) {
  if (manualKey) return Buffer.from(manualKey, 'base64');
  const res = await fetch(new URL(keyUrl, BASE));
  if (res.status === 401) {
    const info = await res.json().catch(() => ({}));
    if (info.need_captcha) {
      throw new Error('该模型需要人机验证：请在浏览器打开 https://rocom.vip/pet-viewer 加载这只精灵，' +
        '在开发者工具 Network 里找到 key/... 的响应，把其中的 key 用 --key 传进来');
    }
    throw new Error('密钥获取失败：HTTP 401');
  }
  if (res.status === 429) {
    const detail = await res.json().catch(() => ({}));
    throw new Error(detail.error === 'daily_limit'
      ? `今天已看过 ${detail.daily_limit || 20} 只不同模型，明天再来`
      : '操作太频繁，请稍后再试');
  }
  if (!res.ok) throw new Error(`密钥获取失败：HTTP ${res.status}`);
  return Buffer.from((await res.json()).key, 'base64');
}

// AES-256-GCM 解密 RPE1 包：magic(4) + nonce(12) + 密文含16字节tag；AAD = id:sha256
async function decryptRpe(buf, key, petId, sha256Hex) {
  if (buf.subarray(0, 4).toString('latin1') !== 'RPE1') throw new Error('模型包加密头损坏');
  const iv = buf.subarray(4, 16);
  const ciphertext = buf.subarray(16);
  const aad = new TextEncoder().encode(petId + ':' + sha256Hex);
  const cryptoKey = await webcrypto.subtle.importKey('raw', key, 'AES-GCM', false, ['decrypt']);
  try {
    const plain = await webcrypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: aad }, cryptoKey, ciphertext);
    return Buffer.from(plain);
  } catch {
    throw new Error('模型包解密失败（密钥不对或数据损坏）');
  }
}

// 按 ZIP_STORED 顺序读条目（无压缩，包内只有本地文件头 + 数据）
function readStoredZip(buf) {
  const entries = [];
  let pos = 0;
  while (pos + 4 <= buf.length && buf.readUInt32LE(pos) === 0x04034b50) {
    const flags = buf.readUInt16LE(pos + 6);
    const method = buf.readUInt16LE(pos + 8);
    const size = buf.readUInt32LE(pos + 18);
    const unpacked = buf.readUInt32LE(pos + 22);
    const nameLen = buf.readUInt16LE(pos + 26);
    const extraLen = buf.readUInt16LE(pos + 28);
    const begin = pos + 30 + nameLen + extraLen;
    const end = begin + size;
    if ((flags & 9) || method !== 0 || size !== unpacked || end > buf.length) throw new Error('模型包条目损坏或不受支持');
    const name = buf.subarray(pos + 30, pos + 30 + nameLen).toString('utf8');
    if (!name || name.startsWith('/') || name.includes('\\') || name.split('/').includes('..')) throw new Error('模型包路径无效：' + name);
    entries.push({ name, data: buf.subarray(begin, end) });
    pos = end;
  }
  return entries;
}

// 主流程：找条目 → 下载 → 解密 → 校验 → 落盘
async function main() {
  const args = parseArgs(process.argv);
  if (!args.query) { console.error('用法：node fetch-roco-pet.mjs <精灵名或id> [--out 目录] [--key base64密钥]'); process.exit(1); }

  const catalog = await (await fetch(CATALOG_URL)).json();
  const hits = findPet(catalog.pets || [], args.query);
  if (!hits.length) throw new Error('目录里没找到：' + args.query);
  if (hits.length > 1) {
    console.log(`匹配到 ${hits.length} 个，默认取第一个；可用 id 精确指定：`);
    for (const h of hits.slice(0, 15)) console.log(`  ${h.id}  ${h.name}`);
  }
  const entry = hits[0];
  const encrypted = !!entry.keyUrl;
  console.log(`目标：${entry.name} (${entry.id})，动画 ${entry.capabilities?.animations ?? '?'} 段，约 ${(entry.bytes / 1048576).toFixed(1)} MB，加密=${encrypted}`);

  console.log('下载模型包…');
  const res = await fetch(new URL(entry.url, CATALOG_URL));
  if (!res.ok) throw new Error(`下载失败：HTTP ${res.status}`);
  let buf = Buffer.from(await res.arrayBuffer());
  const expected = entry.bytes + (encrypted ? 32 : 0);
  if (buf.length !== expected) throw new Error(`模型包大小不符：${buf.length} ≠ ${expected}`);

  if (encrypted) {
    console.log('取密钥并解密…');
    const key = await fetchKey(entry.keyUrl, args.key);
    buf = await decryptRpe(buf, key, entry.id, entry.sha256);
  }

  const digest = createHash('sha256').update(buf).digest('hex');
  if (digest !== entry.sha256) throw new Error('模型包 SHA-256 校验失败');

  const outDir = resolve(args.out || entry.name);
  const files = readStoredZip(buf);
  console.log(`解包到 ${outDir}（${files.length} 个文件）`);
  let total = 0;
  for (const f of files) {
    if (f.name.endsWith('/')) continue;
    const target = join(outDir, f.name);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, f.data);
    // gzip 压缩的模型顺手解成 .glb，方便直接查看
    if (f.name.endsWith('.glb.gz')) {
      const glb = gunzipSync(f.data);
      writeFileSync(target.slice(0, -3), glb);
      console.log(`  ${f.name} → ${f.name.slice(0, -3)}  ${glb.length} B`);
    }
    total += f.data.length;
    console.log(`  ${f.name}  ${f.data.length} B`);
  }
  console.log(`完成，明文共 ${(total / 1048576).toFixed(1)} MB`);
}

main().catch(err => { console.error('失败：' + err.message); process.exit(1); });
