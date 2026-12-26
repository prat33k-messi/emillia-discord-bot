const https = require('https');
const fs = require('fs');
const path = require('path');
const {
  AttachmentBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  TextDisplayBuilder,
  SeparatorBuilder,
  MediaGalleryBuilder,
  MediaGalleryItemBuilder,
  MessageFlags
} = require('discord.js');
const { createCanvas, loadImage } = require('@napi-rs/canvas');
let GIFEncoder = null;
try { GIFEncoder = require('gif-encoder-2'); } catch (e) {}
const { getUserLevelData } = require('./leveling-feature');
const { loadUserFixedStats, fixedAuraCache, fixedIqCache } = require('./fixed-stats-feature');

const MASTER_USER_ID = '1013822181379162142';
const LF_SETUP_CHANNEL_ID = '1555229239727493150';
const VERIFIED_ROLE_ID = '1572669219596804186';

// Test Mode: true = only Master (1013822181379162142) can use LF Card commands
let LF_TEST_MODE = true;

const CARD_FONT = 'DejaVu Sans, Liberation Sans, Noto Sans, sans-serif';
const lfCache = new Map();
const pendingSelections = new Map();

function buildContainer({ title, description, footer, imageUrl = null, components = [], ephemeral = false }) {
  const container = new ContainerBuilder();
  if (title) {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(`**${title}**`));
  }
  if (description) {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(description));
  }
  if (imageUrl) {
    container.addMediaGalleryComponents(
      new MediaGalleryBuilder().addItems(new MediaGalleryItemBuilder().setURL(imageUrl))
    );
  }
  if (Array.isArray(components) && components.length > 0) {
    container.addSeparatorComponents(new SeparatorBuilder());
    for (const row of components) {
      container.addActionRowComponents(row);
    }
  }
  if (footer) {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(`-# ${footer}`));
  }
  const payload = {
    components: [container],
    flags: MessageFlags.IsComponentsV2
  };
  if (ephemeral) payload.flags |= MessageFlags.Ephemeral;
  return payload;
}

function queryAniList(query, variables) {
  return new Promise((resolve) => {
    const body = JSON.stringify({ query, variables });
    const req = https.request({
      hostname: 'graphql.anilist.co',
      path: '/',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'Content-Length': Buffer.byteLength(body)
      }
    }, (res) => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        try {
          resolve(JSON.parse(data));
        } catch (e) {
          resolve(null);
        }
      });
    });
    req.on('error', () => resolve(null));
    req.write(body);
    req.end();
  });
}

async function searchAniListAnime(search) {
  const q = `
    query ($search: String) {
      Media(search: $search, type: ANIME, sort: POPULARITY_DESC) {
        id
        title { english romaji }
        coverImage { large medium }
      }
    }
  `;
  const res = await queryAniList(q, { search });
  const m = res?.data?.Media;
  if (!m) return null;
  return {
    name: m.title?.english || m.title?.romaji || search,
    imageUrl: m.coverImage?.large || m.coverImage?.medium || null
  };
}

async function searchAniListCharacter(search) {
  const q = `
    query ($search: String) {
      Character(search: $search, sort: FAVOURITES_DESC) {
        id
        name { full }
        image { large medium }
      }
    }
  `;
  const res = await queryAniList(q, { search });
  const c = res?.data?.Character;
  if (!c) return null;
  return {
    name: c.name?.full || search,
    imageUrl: c.image?.large || c.image?.medium || null
  };
}

async function getLfProfile(userId, db = null) {
  if (lfCache.has(userId)) return lfCache.get(userId);
  let data = {
    userId,
    theme: 'male', // 'male' (red) | 'female' (pink)
    name: '',
    bio: '',
    animeName: '',
    animeImage: '',
    charName: '',
    charImage: '',
    bestieId: '',
    birthday: '',
    dmStatus: '',
    continent: '',
    specialInfo: ''
  };
  if (db) {
    try {
      const doc = await db.collection('aiko_lf_cards').doc(userId).get();
      if (doc.exists) data = { ...data, ...doc.data() };
    } catch (err) {}
  }
  lfCache.set(userId, data);
  return data;
}

async function saveLfProfile(userId, data, db = null) {
  lfCache.set(userId, data);
  if (db) {
    try {
      await db.collection('aiko_lf_cards').doc(userId).set({
        ...data,
        updatedAt: new Date()
      }, { merge: true });
    } catch (err) {}
  }
}

function isLfComplete(profile) {
  return Boolean(profile && profile.name && profile.bio && profile.animeName && profile.charName);
}

function drawWrappedText(ctx, text, x, y, maxWidth, lineHeight, maxLines = 2) {
  const words = (text || '').split(/\s+/);
  let line = '';
  let lines = 0;
  for (let i = 0; i < words.length; i++) {
    const test = line ? `${line} ${words[i]}` : words[i];
    if (ctx.measureText(test).width > maxWidth && line) {
      ctx.fillText(line, x, y + lines * lineHeight);
      lines++;
      line = words[i];
      if (lines >= maxLines - 1) {
        let rest = words.slice(i).join(' ');
        while (ctx.measureText(rest + '...').width > maxWidth && rest.length > 3) {
          rest = rest.slice(0, -1);
        }
        if (i < words.length - 1 && rest !== words[i]) rest += '...';
        ctx.fillText(rest, x, y + lines * lineHeight);
        return;
      }
    } else {
      line = test;
    }
  }
  if (line) ctx.fillText(line, x, y + lines * lineHeight);
}

function drawSnowflake(ctx, x, y, r, color, alpha) {
  ctx.save();
  ctx.translate(x, y);
  ctx.strokeStyle = color;
  ctx.globalAlpha = alpha;
  ctx.lineWidth = 1.2;
  for (let i = 0; i < 6; i++) {
    ctx.rotate(Math.PI / 3);
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(0, r);
    ctx.stroke();
  }
  ctx.restore();
}

function createSnowSprites(isFemale) {
  const s = 64;
  const orb = createCanvas(s, s);
  const og = orb.getContext('2d');
  const r = og.createRadialGradient(32, 32, 0, 32, 32, 32);
  if (isFemale) {
    r.addColorStop(0, 'rgba(255, 244, 251, 1)');
    r.addColorStop(0.35, 'rgba(255, 205, 235, 0.75)');
    r.addColorStop(1, 'rgba(255, 150, 210, 0)');
  } else {
    r.addColorStop(0, 'rgba(255, 244, 246, 1)');
    r.addColorStop(0.35, 'rgba(255, 190, 200, 0.75)');
    r.addColorStop(1, 'rgba(255, 80, 110, 0)');
  }
  og.fillStyle = r;
  og.fillRect(0, 0, s, s);

  const flake = createCanvas(s, s);
  const fg = flake.getContext('2d');
  fg.translate(32, 32);
  fg.strokeStyle = isFemale ? '#ffe0f2' : '#ffe4e8';
  fg.lineWidth = 2.2;
  fg.lineCap = 'round';
  fg.shadowColor = isFemale ? '#ff6fbf' : '#ff2a4b';
  fg.shadowBlur = 8;
  for (let a = 0; a < 3; a++) {
    fg.save();
    fg.rotate((a * Math.PI) / 3);
    fg.beginPath();
    fg.moveTo(-24, 0);
    fg.lineTo(24, 0);
    for (const d of [1, -1]) {
      fg.moveTo(d * 13, 0);
      fg.lineTo(d * 19, -6);
      fg.moveTo(d * 13, 0);
      fg.lineTo(d * 19, 6);
    }
    fg.stroke();
    fg.restore();
  }
  return { orb, flake };
}

async function generateLfCard(member, profile, guild, db) {
  const width = 1024;
  const height = 576;
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');

  const isFemale = profile.theme === 'female' || profile.theme === 'pink';
  const neonColor = isFemale ? '#ff5ca8' : '#ff2e4c';
  const sideTint = isFemale ? '#220b18' : '#22090e';
  const lineTint = isFemale ? 'rgba(255, 92, 168, 0.32)' : 'rgba(255, 46, 76, 0.32)';

  // 1. Sleek dark rounded card + curved left accent panel (matching reference design)
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(0, 0, width, height, 26);
  ctx.clip();

  ctx.fillStyle = '#0b090e';
  ctx.fillRect(0, 0, width, height);

  // Curved left accent region
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(255, 0);
  ctx.quadraticCurveTo(435, height / 2, 255, height);
  ctx.lineTo(0, height);
  ctx.closePath();
  const sideGrad = ctx.createLinearGradient(0, 0, 360, height);
  sideGrad.addColorStop(0, sideTint);
  sideGrad.addColorStop(1, '#12080c');
  ctx.fillStyle = sideGrad;
  ctx.fill();

  // Crisp curved divider line + subtle second outer arc line
  ctx.beginPath();
  ctx.moveTo(255, 0);
  ctx.quadraticCurveTo(435, height / 2, 255, height);
  ctx.strokeStyle = neonColor;
  ctx.lineWidth = 1.6;
  ctx.globalAlpha = 0.65;
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(286, 0);
  ctx.quadraticCurveTo(468, height / 2, 286, height);
  ctx.strokeStyle = neonColor;
  ctx.lineWidth = 1;
  ctx.globalAlpha = 0.26;
  ctx.stroke();
  ctx.globalAlpha = 1;
  ctx.restore();

  // Crisp glowing outer rounded border
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(2, 2, width - 4, height - 4, 26);
  ctx.strokeStyle = neonColor;
  ctx.lineWidth = 2.5;
  ctx.shadowColor = neonColor;
  ctx.shadowBlur = 12;
  ctx.stroke();
  ctx.restore();

  // 2. Left Panel: Large Circular Avatar + Glowing Ring
  const avX = 185;
  const avY = 266;
  const avR = 132;

  ctx.save();
  ctx.beginPath();
  ctx.arc(avX, avY, avR, 0, Math.PI * 2);
  ctx.clip();
  try {
    const avUrl = member.user.displayAvatarURL({ extension: 'png', size: 512 });
    const avImg = await loadImage(avUrl);
    ctx.drawImage(avImg, avX - avR, avY - avR, avR * 2, avR * 2);
  } catch (e) {
    ctx.fillStyle = '#1f2128';
    ctx.fill();
  }
  ctx.restore();

  ctx.save();
  ctx.beginPath();
  ctx.arc(avX, avY, avR, 0, Math.PI * 2);
  ctx.strokeStyle = neonColor;
  ctx.lineWidth = 4.5;
  ctx.shadowColor = neonColor;
  ctx.shadowBlur = 22;
  ctx.stroke();
  ctx.restore();

  // Fetch live stats: Level (check highest Level X+ role too), Highest Role, Aura, IQ
  const levelData = await getUserLevelData(member.id, member.user.username, db);
  let roleLevelNum = 0;
  let roleLevelDisplay = '';
  if (member.roles?.cache) {
    for (const r of member.roles.cache.values()) {
      const m = (r.name || '').match(/^level\s*(\d+\+?)$/i);
      if (m) {
        const n = parseInt(m[1], 10);
        if (n > roleLevelNum) {
          roleLevelNum = n;
          roleLevelDisplay = m[1];
        }
      }
    }
  }
  const numericLevel = levelData.level || 1;
  const displayLevel = roleLevelNum > numericLevel ? roleLevelDisplay : `${numericLevel}`;

  const stats = await loadUserFixedStats(db, member.id);
  const rawAura = stats?.fixedAura ?? fixedAuraCache.get(member.id) ?? stats?.lastAura;
  const cachedIq = fixedIqCache.get(member.id);
  const rawIq = stats?.fixedIq?.score ?? (cachedIq && typeof cachedIq === 'object' ? cachedIq.score : cachedIq) ?? stats?.lastIq;

  // Overlapping Level Badge Circle (bottom-right of avatar)
  const lvlBadgeX = 286;
  const lvlBadgeY = 392;
  const lvlBadgeR = 44;
  ctx.save();
  ctx.fillStyle = neonColor;
  ctx.shadowColor = neonColor;
  ctx.shadowBlur = 14;
  ctx.beginPath();
  ctx.arc(lvlBadgeX, lvlBadgeY, lvlBadgeR, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  ctx.textAlign = 'center';
  ctx.fillStyle = '#0b090e';
  ctx.font = `bold 15px ${CARD_FONT}`;
  ctx.fillText('Level', lvlBadgeX, lvlBadgeY - 8);
  ctx.font = `bold ${displayLevel.length >= 3 ? 28 : 32}px ${CARD_FONT}`;
  ctx.fillText(displayLevel, lvlBadgeX, lvlBadgeY + 24);

  // Bottom-left watermark
  ctx.textAlign = 'left';
  ctx.fillStyle = '#9ca3af';
  ctx.font = `14px ${CARD_FONT}`;
  ctx.fillText('AniPedia Lifestyle Card', 44, height - 28);

  // 3. Right Panel Content
  const rx = 418;
  const rightEdge = width - 48;

  const highestRole = member.roles?.highest && member.roles.highest.id !== guild.id
    ? member.roles.highest.name
    : 'Member';
  const roleColor = (member.roles?.highest?.hexColor && member.roles.highest.hexColor !== '#000000')
    ? member.roles.highest.hexColor
    : neonColor;

  // Display Name & @username
  const displayNameText = (profile.name || member.displayName).slice(0, 20);
  ctx.textAlign = 'left';
  ctx.fillStyle = '#ffffff';
  ctx.font = `bold 50px ${CARD_FONT}`;
  ctx.fillText(displayNameText, rx, 96);

  ctx.fillStyle = '#9ca3af';
  ctx.font = `18px ${CARD_FONT}`;
  ctx.fillText(`@${member.user.username}`, rx, 126);

  // Sub-row: HighestRole • Aura • IQ
  ctx.font = `bold 17px ${CARD_FONT}`;
  ctx.fillStyle = roleColor;
  const roleStr = highestRole.slice(0, 22);
  ctx.fillText(roleStr, rx, 160);
  const roleW = ctx.measureText(roleStr).width;

  const auraText = `Aura: ${typeof rawAura === 'number' ? `${rawAura}%` : 'Unrolled'}`;
  const iqText = `IQ: ${typeof rawIq === 'number' ? `${rawIq}%` : 'Unrolled'}`;
  ctx.fillStyle = '#e5e7eb';
  const auraStartX = rx + roleW + 24;
  ctx.fillText(auraText, auraStartX, 160);
  const auraW = ctx.measureText(auraText).width;
  ctx.fillText(iqText, auraStartX + auraW + 24, 160);

  // 2-Column Bio & Special Info
  ctx.fillStyle = neonColor;
  ctx.font = `14px ${CARD_FONT}`;
  ctx.fillText('Bio', rx, 208);
  ctx.fillText('Special info', 700, 208);

  ctx.fillStyle = '#ffffff';
  ctx.font = `bold 19px ${CARD_FONT}`;
  drawWrappedText(ctx, profile.bio || 'Not Set', rx, 236, 260, 24, 2);
  drawWrappedText(ctx, (profile.specialInfo || '').trim() || 'Not Set', 700, 236, 280, 24, 2);

  // Divider 1
  ctx.strokeStyle = lineTint;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(rx, 276);
  ctx.lineTo(rightEdge, 276);
  ctx.stroke();

  // 4-Column Metadata Row (Joined | Birthday | Region | DMs)
  const joinedStr = member.joinedAt
    ? member.joinedAt.toLocaleDateString('en-US', { month: 'short', day: '2-digit', year: 'numeric' })
    : 'Unknown';

  const metaCols = [
    { x: rx, lbl: 'Joined', val: joinedStr },
    { x: 618, lbl: 'Birthday', val: profile.birthday || 'Not Set' },
    { x: 762, lbl: 'Region', val: profile.continent || 'Not Set' },
    { x: 892, lbl: 'DMs', val: profile.dmStatus || 'Not Set' }
  ];

  for (const col of metaCols) {
    ctx.textAlign = 'left';
    ctx.fillStyle = neonColor;
    ctx.font = `14px ${CARD_FONT}`;
    ctx.fillText(col.lbl, col.x, 308);
    ctx.fillStyle = '#ffffff';
    ctx.font = `bold 18px ${CARD_FONT}`;
    ctx.fillText(col.val.slice(0, 14), col.x, 336);
  }

  // Divider 2
  ctx.strokeStyle = lineTint;
  ctx.beginPath();
  ctx.moveTo(rx, 360);
  ctx.lineTo(rightEdge, 360);
  ctx.stroke();

  // 3 Circular Showcase Badges (Favorite Anime, Favorite Character, Bestie)
  let bestieMember = null;
  if (profile.bestieId && guild) {
    bestieMember = guild.members.cache.get(profile.bestieId) || await guild.members.fetch(profile.bestieId).catch(() => null);
  }

  const circleItems = [
    {
      cx: 505,
      lbl: 'Favorite anime',
      val: profile.animeName || 'Not Set',
      imgUrl: profile.animeImage || null
    },
    {
      cx: 695,
      lbl: 'Favorite character',
      val: profile.charName || 'Not Set',
      imgUrl: profile.charImage || null
    },
    {
      cx: 885,
      lbl: 'Bestie',
      val: bestieMember ? `${bestieMember.displayName}` : 'Not Set',
      imgUrl: bestieMember ? bestieMember.user.displayAvatarURL({ extension: 'png', size: 256 }) : null
    }
  ];

  const circleY = 434;
  const circleR = 44;
  for (const item of circleItems) {
    ctx.save();
    ctx.beginPath();
    ctx.arc(item.cx, circleY, circleR, 0, Math.PI * 2);
    ctx.clip();
    if (item.imgUrl) {
      try {
        const img = await loadImage(item.imgUrl);
        ctx.drawImage(img, item.cx - circleR, circleY - circleR, circleR * 2, circleR * 2);
      } catch (e) {
        ctx.fillStyle = '#252630';
        ctx.fill();
      }
    } else {
      ctx.fillStyle = '#252630';
      ctx.fill();
    }
    ctx.restore();

    ctx.beginPath();
    ctx.arc(item.cx, circleY, circleR, 0, Math.PI * 2);
    ctx.strokeStyle = neonColor;
    ctx.lineWidth = 2;
    ctx.stroke();

    ctx.textAlign = 'center';
    ctx.fillStyle = neonColor;
    ctx.font = `14px ${CARD_FONT}`;
    ctx.fillText(item.lbl, item.cx, circleY + 68);

    ctx.fillStyle = '#ffffff';
    ctx.font = `bold 17px ${CARD_FONT}`;
    ctx.fillText((item.val || 'Not Set').slice(0, 18), item.cx, circleY + 92);
  }

  // Verified "ANI VERIFIED" Stamp in open top-right corner
  const isVerified = member.roles?.cache?.has(VERIFIED_ROLE_ID) ||
    member.roles?.cache?.some(r => r.name.toLowerCase().includes('verified'));

  if (isVerified) {
    const stampX = width - 56;
    const stampY = height - 52;
    ctx.save();
    ctx.translate(stampX, stampY);
    ctx.rotate(-0.22);

    ctx.strokeStyle = neonColor;
    ctx.fillStyle = 'rgba(11, 9, 14, 0.90)';
    ctx.lineWidth = 2.2;
    ctx.shadowColor = neonColor;
    ctx.shadowBlur = 10;
    ctx.beginPath();
    ctx.arc(0, 0, 32, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    ctx.shadowBlur = 0;
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 3]);
    ctx.beginPath();
    ctx.arc(0, 0, 26, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.textAlign = 'center';
    ctx.fillStyle = '#ffffff';
    ctx.font = `bold 14px ${CARD_FONT}`;
    ctx.fillText('ANI', 0, -2);
    ctx.fillStyle = neonColor;
    ctx.font = `bold 9px ${CARD_FONT}`;
    ctx.fillText('VERIFIED', 0, 11);
    ctx.restore();
  }

  return { buffer: canvas.toBuffer('image/png'), ext: 'png' };
}

async function handleLfCommand(message, client, db, sendContainer) {
  if (!message || !message.guild || message.author.bot) return false;

  const trimmed = (message.content || '').trim();
  const clean = trimmed.replace(/^[<-]/, '').trim();
  const args = clean.split(/\s+/);
  const cmd = (args[0] || '').toLowerCase();

  const lfCmds = new Set([
    'setuplf', 'setname', 'setbio', 'setanime', 'setchar', 'setcharacter',
    'setbestie', 'setbday', 'setbirthday', 'setdm', 'setcontinent', 'setregion',
    'setinfo', 'setspecial', 'setgender', 'settheme', 'lf'
  ]);
  if (!lfCmds.has(cmd)) return false;

  const authorId = message.author.id;
  if (LF_TEST_MODE && authorId !== MASTER_USER_ID) {
    await sendContainer(message, 'Sorry, the Lifestyle Card is currently in private testing.');
    return true;
  }

  if (cmd === 'setuplf') {
    const targetCh = message.guild.channels.cache.get(LF_SETUP_CHANNEL_ID) || message.channel;
    await sendContainer(targetCh, {
      title: 'Create Your AniPedia Lifestyle Card',
      description:
        `Use the commands below to build your personal **LF Card**:\n\n` +
        `• \`<setname <your name>\` — Set your card name\n` +
        `• \`<setbio <your bio>\` — Set your bio\n` +
        `• \`<setbday <DD-MM>\` — Set your birthday (e.g. \`24-12\` or \`Dec 24\`)\n` +
        `• \`<setdm open|closed\` — Set DM status (\`yes\`/\`no\` or \`open\`/\`closed\`)\n` +
        `• \`<setcontinent <continent>\` — Set your continent (e.g. \`Asia\`, \`Europe\`)\n` +
        `• \`<setinfo <text>\` — Add any special info or vibe\n` +
        `• \`<setanime <name>\` — Search AniList (or attach your own image)\n` +
        `• \`<setchar <name>\` — Search AniList character (or attach your own image)\n` +
        `• \`<setbestie @user\` — Set your Bestie\n` +
        `• \`<setgender male|female\` — Choose Red (Male) or Pink (Female) Christmas theme\n` +
        `• \`<lf\` — View your Lifestyle Card`,
      footer: 'AniPedia Lifestyle Card'
    });
    if (targetCh !== message.channel) {
      await sendContainer(message, `Posted LF setup guide in <#${targetCh.id}>.`);
    }
    return true;
  }

  const profile = await getLfProfile(authorId, db);

  if (cmd === 'setname') {
    const val = args.slice(1).join(' ').trim().slice(0, 30);
    if (!val) {
      await sendContainer(message, 'Usage: `<setname <your name>`');
      return true;
    }
    profile.name = val;
    await saveLfProfile(authorId, profile, db);
    await sendContainer(message, `LF Card name set to **${val}**.`);
    return true;
  }

  if (cmd === 'setbio') {
    const val = args.slice(1).join(' ').trim().slice(0, 140);
    if (!val) {
      await sendContainer(message, 'Usage: `<setbio <your bio>`');
      return true;
    }
    profile.bio = val;
    await saveLfProfile(authorId, profile, db);
    await sendContainer(message, `LF Card bio updated.`);
    return true;
  }

  if (cmd === 'setgender' || cmd === 'settheme') {
    const val = (args[1] || '').toLowerCase();
    if (!['male', 'female', 'red', 'pink'].includes(val)) {
      await sendContainer(message, 'Usage: `<setgender male` (Red) or `<setgender female` (Pink).');
      return true;
    }
    profile.theme = (val === 'female' || val === 'pink') ? 'female' : 'male';
    await saveLfProfile(authorId, profile, db);
    await sendContainer(message, `LF Card theme set to **${profile.theme === 'female' ? 'Pink (Female)' : 'Red (Male)'}**.`);
    return true;
  }

  if (cmd === 'setbestie') {
    const target = message.mentions.members.first();
    if (!target || target.user.bot || target.id === authorId) {
      await sendContainer(message, 'Usage: `<setbestie @user`');
      return true;
    }
    profile.bestieId = target.id;
    await saveLfProfile(authorId, profile, db);
    await sendContainer(message, `LF Card Bestie set to <@${target.id}>.`);
    return true;
  }

  if (cmd === 'setbday' || cmd === 'setbirthday') {
    const raw = args.slice(1).join(' ').trim();
    if (!raw) {
      await sendContainer(message, 'Usage: `<setbday 24-12` or `<setbday Dec 24`');
      return true;
    }
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    let formatted = '';
    const numMatch = raw.match(/^(\d{1,2})[\/\-](\d{1,2})(?:[\/\-]\d{2,4})?$/);
    if (numMatch) {
      const day = parseInt(numMatch[1], 10);
      const mon = parseInt(numMatch[2], 10);
      if (mon >= 1 && mon <= 12 && day >= 1 && day <= 31) {
        formatted = `${months[mon - 1]} ${String(day).padStart(2, '0')}`;
      }
    } else {
      formatted = raw.slice(0, 20);
    }
    if (!formatted) {
      await sendContainer(message, 'Invalid date. Example: `<setbday 24-12` or `<setbday Dec 24`');
      return true;
    }
    profile.birthday = formatted;
    await saveLfProfile(authorId, profile, db);
    await sendContainer(message, `LF Card birthday set to **${formatted}**.`);
    return true;
  }

  if (cmd === 'setdm') {
    const val = (args[1] || '').toLowerCase();
    if (!['yes', 'no', 'open', 'closed', 'close'].includes(val)) {
      await sendContainer(message, 'Usage: `<setdm yes` (Open) or `<setdm no` (Closed).');
      return true;
    }
    const status = (val === 'yes' || val === 'open') ? 'Open' : 'Closed';
    profile.dmStatus = status;
    await saveLfProfile(authorId, profile, db);
    await sendContainer(message, `LF Card DM status set to **${status}**.`);
    return true;
  }

  if (cmd === 'setcontinent' || cmd === 'setregion') {
    const val = args.slice(1).join(' ').trim().slice(0, 24);
    if (!val) {
      await sendContainer(message, 'Usage: `<setcontinent Asia` (or Europe, North America, etc.)');
      return true;
    }
    profile.continent = val;
    await saveLfProfile(authorId, profile, db);
    await sendContainer(message, `LF Card continent set to **${val}**.`);
    return true;
  }

  if (cmd === 'setinfo' || cmd === 'setspecial') {
    const val = args.slice(1).join(' ').trim().slice(0, 60);
    if (!val) {
      await sendContainer(message, 'Usage: `<setinfo <short special note>`');
      return true;
    }
    profile.specialInfo = val;
    await saveLfProfile(authorId, profile, db);
    await sendContainer(message, `LF Card special info set to **${val}**.`);
    return true;
  }

  if (cmd === 'setanime' || cmd === 'setchar' || cmd === 'setcharacter') {
    const isAnime = cmd === 'setanime';
    const query = args.slice(1).join(' ').trim();
    const attached = message.attachments?.first();

    if (!query && !attached) {
      await sendContainer(message, `Usage: \`<${cmd} <name>\` (you can also attach a custom image).`);
      return true;
    }

    if (attached && attached.contentType?.startsWith('image/')) {
      if (isAnime) {
        profile.animeName = query || 'Custom Anime';
        profile.animeImage = attached.url;
      } else {
        profile.charName = query || 'Custom Character';
        profile.charImage = attached.url;
      }
      await saveLfProfile(authorId, profile, db);
      await sendContainer(message, `Saved your custom ${isAnime ? 'anime' : 'character'} (**${isAnime ? profile.animeName : profile.charName}**) with your attached image.`);
      return true;
    }

    const match = isAnime ? await searchAniListAnime(query) : await searchAniListCharacter(query);
    if (!match) {
      await sendContainer(message, `No AniList match found for \`${query}\`. You can also run \`<${cmd} ${query}\` with an attached image.`);
      return true;
    }

    const token = `${Date.now()}_${authorId}`;
    pendingSelections.set(token, {
      userId: authorId,
      type: isAnime ? 'anime' : 'char',
      name: match.name,
      imageUrl: match.imageUrl || ''
    });

    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`lf_confirm_${token}`)
        .setLabel('Confirm')
        .setStyle(ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId(`lf_cancel_${token}`)
        .setLabel('Cancel')
        .setStyle(ButtonStyle.Danger)
    );

    await message.reply(buildContainer({
      title: `AniList ${isAnime ? 'Anime' : 'Character'} Match`,
      description: `Found: **${match.name}**\nClick **Confirm** to save this to your LF Card (or re-run \`<${cmd} <name>\` with an attached image).`,
      imageUrl: match.imageUrl,
      components: [row]
    }));
    return true;
  }

  // <lf [@user]
  if (cmd === 'lf') {
    const targetMember = message.mentions.members.first() || message.member;
    const targetProfile = await getLfProfile(targetMember.id, db);

    if (!isLfComplete(targetProfile)) {
      const msgText = targetMember.id === authorId
        ? `Please create your LF card at <#${LF_SETUP_CHANNEL_ID}> using \`<setname\`, \`<setbio\`, \`<setanime\`, and \`<setchar\`.`
        : `<@${targetMember.id}> has not created their LF card yet. They can create it at <#${LF_SETUP_CHANNEL_ID}>.`;
      await sendContainer(message, msgText);
      return true;
    }

    if (message.channel.sendTyping) message.channel.sendTyping().catch(() => {});
    const { buffer, ext } = await generateLfCard(targetMember, targetProfile, message.guild, db);
    const attachment = new AttachmentBuilder(buffer, { name: `lf_${targetMember.id}.${ext}` });
    await message.reply({ files: [attachment] });
    return true;
  }

  return false;
}

async function handleLfButton(interaction, db) {
  const id = interaction.customId || '';
  if (!id.startsWith('lf_confirm_') && !id.startsWith('lf_cancel_')) return false;

  const isConfirm = id.startsWith('lf_confirm_');
  const token = id.replace(isConfirm ? 'lf_confirm_' : 'lf_cancel_', '');
  const pending = pendingSelections.get(token);

  if (!pending) {
    await interaction.reply(buildContainer({ description: 'This selection has expired.', ephemeral: true }));
    return true;
  }
  if (interaction.user.id !== pending.userId && interaction.user.id !== MASTER_USER_ID) {
    await interaction.reply(buildContainer({ description: 'Only the member who searched can confirm this.', ephemeral: true }));
    return true;
  }

  pendingSelections.delete(token);
  if (!isConfirm) {
    await interaction.update(buildContainer({ title: 'Cancelled', description: 'Selection cancelled.' }));
    return true;
  }

  const profile = await getLfProfile(pending.userId, db);
  if (pending.type === 'anime') {
    profile.animeName = pending.name;
    profile.animeImage = pending.imageUrl;
  } else {
    profile.charName = pending.name;
    profile.charImage = pending.imageUrl;
  }
  await saveLfProfile(pending.userId, profile, db);

  await interaction.update(buildContainer({
    title: 'Saved to LF Card',
    description: `Set favorite ${pending.type === 'anime' ? 'anime' : 'character'} to **${pending.name}**.`,
    footer: 'AniPedia Lifestyle Card'
  }));
  return true;
}

module.exports = {
  handleLfCommand,
  handleLfButton,
  LF_TEST_MODE,
  LF_SETUP_CHANNEL_ID
};
