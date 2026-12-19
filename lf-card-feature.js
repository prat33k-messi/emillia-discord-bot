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
  const neonColor = isFemale ? '#ff4da6' : '#ff2a4b';
  const glowColor = isFemale ? 'rgba(255, 77, 166, 0.35)' : 'rgba(255, 42, 75, 0.35)';
  const tintBg = isFemale ? 'rgba(255, 77, 166, 0.10)' : 'rgba(255, 42, 75, 0.10)';

  // Try loading custom PNG template from assets/lf/male.png or female.png
  const fileKey = isFemale ? 'female' : 'male';
  const customPaths = [
    path.join(__dirname, 'assets', 'lf', `${fileKey}.png`),
    path.join(__dirname, 'assets', 'lf', `${fileKey}.jpg`)
  ];
  let bgImg = null;
  for (const p of customPaths) {
    if (fs.existsSync(p)) {
      try { bgImg = await loadImage(p); break; } catch (e) {}
    }
  }

  if (bgImg) {
    ctx.drawImage(bgImg, 0, 0, width, height);
  } else {
    // Procedural Christmas Falling-Snow Neon Frame matching user's template
    ctx.fillStyle = '#09090d';
    ctx.fillRect(0, 0, width, height);

    // Bottom festive glow
    const grad = ctx.createLinearGradient(0, height * 0.55, 0, height);
    grad.addColorStop(0, 'rgba(0,0,0,0)');
    grad.addColorStop(1, tintBg);
    ctx.fillStyle = grad;
    ctx.fillRect(24, 24, width - 48, height - 48);

    // Falling snow particles & snowflakes (deterministic pattern)
    for (let i = 0; i < 65; i++) {
      const sx = ((i * 173 + 31) % (width - 40)) + 20;
      const sy = ((i * 97 + 19) % (height - 40)) + 20;
      const sr = (i % 3) + 1.5;
      ctx.fillStyle = i % 5 === 0 ? neonColor : '#ffffff';
      ctx.globalAlpha = 0.25 + (i % 5) * 0.12;
      ctx.beginPath();
      ctx.arc(sx, sy, sr, 0, Math.PI * 2);
      ctx.fill();
      if (i % 8 === 0) drawSnowflake(ctx, sx + 12, sy - 8, 7, '#ffd6dc', 0.45);
    }
    ctx.globalAlpha = 1;

    // Outer neon border
    ctx.save();
    ctx.strokeStyle = neonColor;
    ctx.lineWidth = 3.5;
    ctx.shadowColor = neonColor;
    ctx.shadowBlur = 18;
    ctx.beginPath();
    ctx.roundRect(22, 22, width - 44, height - 44, 22);
    ctx.stroke();
    ctx.restore();
  }

  // Top-Right Circular Profile Photo inside glowing ring
  const avX = 855;
  const avY = 148;
  const avR = 82;

  ctx.save();
  ctx.beginPath();
  ctx.arc(avX, avY, avR, 0, Math.PI * 2);
  ctx.clip();
  try {
    const avUrl = member.user.displayAvatarURL({ extension: 'png', size: 512 });
    const avImg = await loadImage(avUrl);
    ctx.drawImage(avImg, avX - avR, avY - avR, avR * 2, avR * 2);
  } catch (e) {
    ctx.fillStyle = '#18181f';
    ctx.fill();
  }
  ctx.restore();

  ctx.save();
  ctx.beginPath();
  ctx.arc(avX, avY, avR, 0, Math.PI * 2);
  ctx.strokeStyle = neonColor;
  ctx.lineWidth = 4;
  ctx.shadowColor = neonColor;
  ctx.shadowBlur = 16;
  ctx.stroke();
  ctx.restore();

  // Fetch live stats: Level, Highest Role, Aura, IQ
  const levelData = await getUserLevelData(member.id, member.user.username, db);
  await loadUserFixedStats(db, member.id);
  const auraVal = fixedAuraCache.get(member.id);
  const iqVal = fixedIqCache.get(member.id);

  const highestRole = member.roles?.highest && member.roles.highest.id !== guild.id
    ? member.roles.highest.name
    : 'Member';
  const roleColor = (member.roles?.highest?.hexColor && member.roles.highest.hexColor !== '#000000')
    ? member.roles.highest.hexColor
    : neonColor;

  const leftX = 62;

  // Name & Handle
  const displayNameText = (profile.name || member.displayName).slice(0, 20);
  ctx.textAlign = 'left';
  ctx.fillStyle = '#ffffff';
  ctx.font = `bold 36px ${CARD_FONT}`;
  ctx.fillText(displayNameText, leftX, 92);
  const nameWidth = ctx.measureText(displayNameText).width;

  ctx.fillStyle = '#9ca3af';
  ctx.font = `18px ${CARD_FONT}`;
  const handleText = `@${member.user.username}`;
  ctx.fillText(handleText, leftX, 118);
  const handleWidth = ctx.measureText(handleText).width;

  // Joined, Bday, DMs, Region in a clean 2x2 grid to the right of Name (left of PFP)
  const joinedStr = member.joinedAt
    ? member.joinedAt.toLocaleDateString('en-US', { month: 'short', day: '2-digit', year: 'numeric' })
    : 'Unknown';
  const col1X = Math.max(340, leftX + Math.max(nameWidth, handleWidth) + 34);
  const col2X = Math.min(590, col1X + 190);

  const drawMetaItem = (mx, my, lbl, val) => {
    ctx.textAlign = 'left';
    ctx.font = `bold 15px ${CARD_FONT}`;
    ctx.fillStyle = neonColor;
    ctx.fillText(lbl, mx, my);
    const lw = ctx.measureText(`${lbl} `).width;
    ctx.font = `15px ${CARD_FONT}`;
    ctx.fillStyle = '#d1d5db';
    ctx.fillText(val, mx + lw, my);
  };

  drawMetaItem(col1X, 86, 'Joined:', joinedStr);
  drawMetaItem(col2X, 86, 'Bday:', profile.birthday || 'Not Set');
  drawMetaItem(col1X, 114, 'DMs:', profile.dmStatus || 'Not Set');
  drawMetaItem(col2X, 114, 'Region:', profile.continent || 'Not Set');

  // Highest Role + Level + Aura + IQ Pills
  ctx.font = `bold 17px ${CARD_FONT}`;
  const roleLabel = highestRole.slice(0, 22);
  const roleW = Math.min(250, ctx.measureText(roleLabel).width + 26);
  ctx.fillStyle = 'rgba(255,255,255,0.08)';
  ctx.beginPath();
  ctx.roundRect(leftX, 140, roleW, 32, 9);
  ctx.fill();
  ctx.strokeStyle = roleColor;
  ctx.lineWidth = 1.5;
  ctx.stroke();
  ctx.fillStyle = roleColor;
  ctx.fillText(roleLabel, leftX + 13, 162);

  const lvlLabel = `Level ${levelData.level || 1}`;
  const lvlX = leftX + roleW + 12;
  const lvlW = ctx.measureText(lvlLabel).width + 26;
  ctx.fillStyle = 'rgba(255,255,255,0.08)';
  ctx.beginPath();
  ctx.roundRect(lvlX, 140, lvlW, 32, 9);
  ctx.fill();
  ctx.strokeStyle = neonColor;
  ctx.stroke();
  ctx.fillStyle = '#ffffff';
  ctx.fillText(lvlLabel, lvlX + 13, 162);

  const auraLabel = `Aura: ${auraVal !== undefined ? `${auraVal}%` : 'Unrolled'}`;
  const iqLabel = `IQ: ${iqVal !== undefined ? iqVal : 'Unrolled'}`;
  const auraX = lvlX + lvlW + 12;
  const auraW = ctx.measureText(auraLabel).width + 24;
  ctx.fillStyle = 'rgba(255,255,255,0.06)';
  ctx.beginPath();
  ctx.roundRect(auraX, 140, auraW, 32, 9);
  ctx.fill();
  ctx.fillStyle = '#e5e7eb';
  ctx.fillText(auraLabel, auraX + 12, 162);

  const iqX = auraX + auraW + 10;
  const iqW = ctx.measureText(iqLabel).width + 24;
  ctx.fillStyle = 'rgba(255,255,255,0.06)';
  ctx.beginPath();
  ctx.roundRect(iqX, 140, iqW, 32, 9);
  ctx.fill();
  ctx.fillStyle = '#e5e7eb';
  ctx.fillText(iqLabel, iqX + 12, 162);

  // Bio Section
  ctx.fillStyle = neonColor;
  ctx.font = `bold 15px ${CARD_FONT}`;
  ctx.fillText('BIO', leftX, 206);

  ctx.fillStyle = '#e5e7eb';
  ctx.font = `19px ${CARD_FONT}`;
  drawWrappedText(ctx, profile.bio, leftX, 232, 650, 24, 2);

  // Creative Special Info Badge Strip
  const specialText = (profile.specialInfo || '').trim() || 'Not Set (use <setinfo)';
  ctx.fillStyle = 'rgba(255, 255, 255, 0.05)';
  ctx.beginPath();
  ctx.roundRect(leftX, 282, 655, 34, 9);
  ctx.fill();
  ctx.strokeStyle = glowColor;
  ctx.lineWidth = 1.2;
  ctx.stroke();

  ctx.fillStyle = neonColor;
  ctx.font = `bold 13px ${CARD_FONT}`;
  ctx.fillText('SPECIAL INFO', leftX + 12, 304);
  const spLabelW = ctx.measureText('SPECIAL INFO   ').width;
  ctx.fillStyle = '#f3f4f6';
  ctx.font = `16px ${CARD_FONT}`;
  drawWrappedText(ctx, specialText, leftX + 12 + spLabelW, 304, 655 - spLabelW - 24, 20, 1);

  // Favorite Anime & Character Boxes (with AniList / Custom small thumbnails)
  const boxY = 336;
  const boxW = 435;
  const boxH = 104;

  const drawFavBox = async (bx, label, itemName, imgUrl) => {
    ctx.fillStyle = 'rgba(17, 18, 24, 0.85)';
    ctx.beginPath();
    ctx.roundRect(bx, boxY, boxW, boxH, 14);
    ctx.fill();
    ctx.strokeStyle = glowColor;
    ctx.lineWidth = 1.5;
    ctx.stroke();

    const thumbX = bx + 14;
    const thumbY = boxY + 14;
    const thumbW = 64;
    const thumbH = 84;
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(thumbX, thumbY, thumbW, thumbH, 8);
    ctx.clip();
    if (imgUrl) {
      try {
        const img = await loadImage(imgUrl);
        ctx.drawImage(img, thumbX, thumbY, thumbW, thumbH);
      } catch (e) {
        ctx.fillStyle = '#1f2937';
        ctx.fillRect(thumbX, thumbY, thumbW, thumbH);
      }
    } else {
      ctx.fillStyle = '#1f2937';
      ctx.fillRect(thumbX, thumbY, thumbW, thumbH);
    }
    ctx.restore();

    ctx.textAlign = 'left';
    ctx.fillStyle = neonColor;
    ctx.font = `bold 14px ${CARD_FONT}`;
    ctx.fillText(label, bx + 94, boxY + 38);

    ctx.fillStyle = '#ffffff';
    ctx.font = `bold 20px ${CARD_FONT}`;
    drawWrappedText(ctx, itemName || 'Not Set', bx + 94, boxY + 68, boxW - 110, 24, 2);
  };

  await drawFavBox(leftX, 'FAVORITE ANIME', profile.animeName, profile.animeImage);
  await drawFavBox(leftX + boxW + 26, 'FAVORITE CHARACTER', profile.charName, profile.charImage);

  // Bottom Bestie Section (with Bestie Profile Photo)
  const bestieY = 486;
  let bestieMember = null;
  if (profile.bestieId && guild) {
    bestieMember = guild.members.cache.get(profile.bestieId) || await guild.members.fetch(profile.bestieId).catch(() => null);
  }

  ctx.textAlign = 'left';
  if (bestieMember) {
    const bAvX = leftX + 26;
    const bAvY = bestieY;
    const bAvR = 24;
    ctx.save();
    ctx.beginPath();
    ctx.arc(bAvX, bAvY, bAvR, 0, Math.PI * 2);
    ctx.clip();
    try {
      const bUrl = bestieMember.user.displayAvatarURL({ extension: 'png', size: 128 });
      const bImg = await loadImage(bUrl);
      ctx.drawImage(bImg, bAvX - bAvR, bAvY - bAvR, bAvR * 2, bAvR * 2);
    } catch (e) {
      ctx.fillStyle = '#1f2937';
      ctx.fill();
    }
    ctx.restore();
    ctx.beginPath();
    ctx.arc(bAvX, bAvY, bAvR, 0, Math.PI * 2);
    ctx.strokeStyle = neonColor;
    ctx.lineWidth = 2;
    ctx.stroke();

    ctx.fillStyle = neonColor;
    ctx.font = `bold 15px ${CARD_FONT}`;
    ctx.fillText('BESTIE', leftX + 64, bestieY - 4);
    ctx.fillStyle = '#ffffff';
    ctx.font = `bold 20px ${CARD_FONT}`;
    ctx.fillText(`${bestieMember.displayName} (@${bestieMember.user.username})`, leftX + 64, bestieY + 20);
  } else {
    ctx.fillStyle = '#9ca3af';
    ctx.font = `18px ${CARD_FONT}`;
    ctx.fillText('Bestie: Not Set (use <setbestie @user)', leftX, bestieY + 6);
  }

  const isVerified = member.roles?.cache?.has(VERIFIED_ROLE_ID) ||
    member.roles?.cache?.some(r => r.name.toLowerCase().includes('verified'));

  if (isVerified) {
    // Official "ANI VERIFIED" tilted circular seal stamp on bottom-right
    const stampX = width - 108;
    const stampY = 492;
    ctx.save();
    ctx.translate(stampX, stampY);
    ctx.rotate(-0.24);

    ctx.strokeStyle = neonColor;
    ctx.fillStyle = 'rgba(17, 18, 24, 0.85)';
    ctx.lineWidth = 2.5;
    ctx.shadowColor = neonColor;
    ctx.shadowBlur = 10;
    ctx.beginPath();
    ctx.arc(0, 0, 42, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    ctx.shadowBlur = 0;
    ctx.lineWidth = 1.2;
    ctx.setLineDash([4, 3]);
    ctx.beginPath();
    ctx.arc(0, 0, 35, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.textAlign = 'center';
    ctx.fillStyle = '#ffffff';
    ctx.font = `bold 18px ${CARD_FONT}`;
    ctx.fillText('ANI', 0, -2);
    ctx.fillStyle = neonColor;
    ctx.font = `bold 11px ${CARD_FONT}`;
    ctx.fillText('VERIFIED', 0, 14);
    ctx.restore();
  } else {
    ctx.textAlign = 'right';
    ctx.fillStyle = '#6b7280';
    ctx.font = `15px ${CARD_FONT}`;
    ctx.fillText('AniPedia Lifestyle Card', width - 52, bestieY + 12);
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
