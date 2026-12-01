// NPC 角色（虛構人物）。avatar 為 10x10 像素圖：每列字元對應 palette 色彩，'.' 為透明。

export const NPCS = {
  boss: {
    name: '林組長', role: '資深 DBA 主管', color: '#89b4fa',
    style: '冷靜、重視流程與風險，會用問題引導你思考。',
    palette: { h: '#45475a', s: '#f5c2a8', e: '#11111b', c: '#89b4fa', g: '#cdd6f4' },
    hair: ['..hhhhhh..', '.hhhhhhhh.'],
    shirt: 'c', glasses: true,
  },
  ap: {
    name: '阿哲', role: 'AP 開發工程師', color: '#f9e2af',
    style: '熱心但急躁，常常希望「直接幫我開就好」。',
    palette: { h: '#7f5539', s: '#f2cdcd', e: '#11111b', c: '#f9e2af', g: '#cdd6f4' },
    hair: ['.hhhhhhhh.', 'hh.hhhh.hh'],
    shirt: 'c', glasses: false,
  },
  sa: {
    name: 'Kevin', role: '系統管理員 SA', color: '#a6e3a1',
    style: '務實、熟悉 Windows 與 Linux，會提醒你權限與資源。',
    palette: { h: '#313244', s: '#e6b89c', e: '#11111b', c: '#a6e3a1', g: '#cdd6f4' },
    hair: ['...hhhh...', '.hhhhhhhh.'],
    shirt: 'c', glasses: false, cap: true,
  },
  sec: {
    name: 'Mia', role: '資安工程師', color: '#f38ba8',
    style: '嚴謹、堅持最小權限原則，對 trust 與 superuser 特別敏感。',
    palette: { h: '#1e1e2e', s: '#f5e0dc', e: '#11111b', c: '#f38ba8', g: '#cdd6f4' },
    hair: ['.hhhhhhhh.', 'hhhhhhhhhh'],
    shirt: 'c', glasses: true, longHair: true,
  },
  noc: {
    name: 'NOC 小夜', role: '監控中心值班', color: '#fab387',
    style: '說話簡短、只講數字與時間，半夜也會打電話給你。',
    palette: { h: '#6c7086', s: '#f2cdcd', e: '#11111b', c: '#fab387', g: '#cdd6f4' },
    hair: ['..hhhhhh..', '.hhhhhhhh.'],
    shirt: 'c', glasses: false, headset: true,
  },
  mentor: {
    name: '老周', role: 'MSSQL DBA 導師', color: '#cba6f7',
    style: '有 15 年 SQL Server 經驗，擅長用 MSSQL 類比，但會提醒「不要以為一樣」。',
    palette: { h: '#bac2de', s: '#e6b89c', e: '#11111b', c: '#cba6f7', g: '#cdd6f4' },
    hair: ['..hhhhhh..', '.h......h.'],
    shirt: 'c', glasses: true,
  },
};

const FACE = {
  normal: ['..........', '...e..e...', '..........', '...mmmm...'],
  happy: ['..........', '...e..e...', '..m....m..', '...mmmm...'],
  worried: ['..b....b..', '...e..e...', '..........', '...mmmm...'],
  angry: ['..bb..bb..', '...e..e...', '..........', '..mmmmmm..'],
  thinking: ['..........', '...e..ee..', '..........', '....mm....'],
};

/** 產生 SVG 像素頭像 */
export function avatarSvg(id, mood = 'normal', size = 48) {
  const n = NPCS[id];
  if (!n) return '';
  const p = n.palette;
  const face = FACE[mood] ?? FACE.normal;
  const rows = [
    n.hair[0],
    n.hair[1],
    n.longHair ? 'hssssssssh' : '.ssssssss.',
    n.glasses ? '.sggsggss.'.replace(/g/g, 'g') : '.ssssssss.',
    '.ssssssss.',
    '.ssssssss.',
    '..ssssss..',
    '...ssss...',
    'cccccccccc',
    'cccccccccc',
  ];
  const px = [];
  const cell = size / 10;
  rows.forEach((r, y) => [...r].forEach((ch, x) => {
    if (ch === '.') return;
    const color = p[ch] ?? p.s;
    px.push(`<rect x="${x * cell}" y="${y * cell}" width="${cell}" height="${cell}" fill="${color}"/>`);
  }));
  // 臉部：眉毛 / 眼睛 / 嘴巴 疊在 row 2..5
  face.forEach((r, i) => [...r].forEach((ch, x) => {
    if (ch === '.') return;
    const y = i + 2;
    const color = ch === 'm' ? (mood === 'angry' ? '#d20f39' : '#8c4a3c') : p.e;
    if (n.glasses && ch === 'e') {
      px.push(`<rect x="${(x - 0.5) * cell}" y="${(y + 0.85) * cell}" width="${cell * 2}" height="${cell * 0.25}" fill="${p.g}"/>`);
    }
    px.push(`<rect x="${x * cell}" y="${(y + 1) * cell}" width="${cell}" height="${cell * (ch === 'b' ? 0.4 : 1)}" fill="${color}"/>`);
  }));
  if (n.cap) px.push(`<rect x="0" y="${cell}" width="${size}" height="${cell * 0.8}" fill="${p.c}"/>`);
  if (n.headset) px.push(`<rect x="0" y="${cell * 3}" width="${cell}" height="${cell * 3}" fill="#585b70"/><rect x="${cell * 9}" y="${cell * 3}" width="${cell}" height="${cell * 3}" fill="#585b70"/><rect x="${cell}" y="${cell * 6}" width="${cell * 2}" height="${cell * 0.6}" fill="#585b70"/>`);
  return `<svg class="avatar" viewBox="0 0 ${size} ${size}" width="${size}" height="${size}" shape-rendering="crispEdges" role="img" aria-label="${n.name}（${n.role}）">${px.join('')}</svg>`;
}
