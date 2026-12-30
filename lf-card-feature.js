const https = require('https');
const fs = require('fs');
const path = require('path');
const {
  AttachmentBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  UserSelectMenuBuilder,
  EmbedBuilder,
  ContainerBuilder,
  TextDisplayBuilder,
  SeparatorBuilder,
  MediaGalleryBuilder,
  MediaGalleryItemBuilder,
  MessageFlags,
  PermissionFlagsBits
} = require('discord.js');
const { createCanvas, loadImage } = require('@napi-rs/canvas');

async function loadImageSafe(src, timeoutMs = 2500) {
  if (!src) return null;
  if (typeof src !== 'string' || src.startsWith('data:')) {
    return await loadImage(src);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(src, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const arr = await res.arrayBuffer();
    return await loadImage(Buffer.from(arr));
  } finally {
    clearTimeout(timer);
  }
}
let GIFEncoder = null;
try { GIFEncoder = require('gif-encoder-2'); } catch (e) {}
const { getUserLevelData } = require('./leveling-feature');
const { loadUserFixedStats, fixedAuraCache, fixedIqCache } = require('./fixed-stats-feature');
const { isHopeless } = require('./discord-limits');

const MASTER_USER_ID = '1013822181379162142';
const LF_SETUP_CHANNEL_ID = '1586459263843438632';
const PAY_TO_WIN_CHANNEL_ID = '1583435845552181378';

// Live for all verified members
let LF_TEST_MODE = false;

const STAFF_BOOSTER_PERK_ROLE_IDS = new Set([
  '1517887565431046267', // Shogun
  '1517888043573317672', // Community Admin
  '1542798540676276224', // Supervisor
  '1521217765833179378', // Senior Moderator
  '1560683368172093464'  // Moderator
]);

function isNitroBooster(member) {
  if (!member) return false;
  if (member.id === MASTER_USER_ID) return true;
  if (member.premiumSince) return true;
  if (member.roles?.cache) {
    return member.roles.cache.some(r => {
      if (r.tags?.premiumSubscriberRole) return true;
      if (STAFF_BOOSTER_PERK_ROLE_IDS.has(r.id)) return true;
      const n = (r.name || '').toLowerCase().trim();
      if (n.includes('server booster') || n.includes('nitro booster') || n === 'booster') return true;
      if (n.includes('junior') || n.includes('jr')) return false;
      return n === 'shogun' || n === 'community admin' || n === 'community admins' ||
             n === 'supervisor' || n === 'senior moderator' || n === 'sr moderator' ||
             n === 'sr. moderator' || n === 'senior mod' || n === 'moderator' || n === 'mod';
    });
  }
  return false;
}

function formatBirthdayInput(raw) {
  if (!raw) return '';
  const trimmed = raw.trim();
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const numMatch = trimmed.match(/^(\d{1,2})[\/\-](\d{1,2})(?:[\/\-]\d{2,4})?$/);
  if (numMatch) {
    const day = parseInt(numMatch[1], 10);
    const mon = parseInt(numMatch[2], 10);
    if (mon >= 1 && mon <= 12 && day >= 1 && day <= 31) {
      return `${months[mon - 1]} ${String(day).padStart(2, '0')}`;
    }
    return '';
  }
  return trimmed.slice(0, 20);
}

const CARD_FONT = 'DejaVu Sans, Liberation Sans, Noto Sans, sans-serif';
const lfCache = new Map();
const pendingSelections = new Map();
const lfViewCooldowns = new Map();
// Members whose card is being drawn, so spamming <lf or Preview can't pile up
const drawingFor = new Set();
let lfSaveCount = 0;

const LF_DB_TIMEOUT_MS = 8000;
// Modals must be opened within 3s of the click and cannot be deferred first
const LF_MODAL_READ_TIMEOUT_MS = 2500;
const LF_PREVIEW_TIMEOUT_MS = 12000;
const LF_STATS_TIMEOUT_MS = 4000;
const ANILIST_TIMEOUT_MS = 3000;

// Firestore retries internally for up to 10 minutes, so never await it unbounded
function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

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
  return new Promise((resolvePromise) => {
    let timer;
    const resolve = (value) => {
      clearTimeout(timer);
      resolvePromise(value);
    };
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
    timer = setTimeout(() => {
      console.error(`[LF AniList] No response after ${ANILIST_TIMEOUT_MS}ms`);
      resolve(null);
      req.destroy();
    }, ANILIST_TIMEOUT_MS);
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

function defaultLfProfile(userId) {
  return {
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
    specialInfo: '',
    customBg: '',
    views: 0
  };
}

// Throws if the stored profile cannot be read, so a blank one is never cached or shown as real
async function getLfProfile(userId, db = null, timeoutMs = LF_DB_TIMEOUT_MS) {
  if (lfCache.has(userId)) return lfCache.get(userId);
  if (!db) return defaultLfProfile(userId);

  const load = async () => {
    const savesBefore = lfSaveCount;
    const doc = await db.collection('aiko_lf_cards').doc(userId).get();
    const data = { ...defaultLfProfile(userId), ...(doc.exists ? doc.data() : {}) };
    // Skip caching if a save landed while reading, as this copy may be outdated
    if (savesBefore === lfSaveCount && !lfCache.has(userId)) lfCache.set(userId, data);
    return data;
  };
  return withTimeout(load(), timeoutMs, 'LF profile read');
}

// Shows a change right away, but only on top of a card that is already loaded. Caching the
// change alone would make the rest of the member's card look empty until the next restart.
function cacheLfChanges(userId, changes) {
  if (lfCache.has(userId)) lfCache.set(userId, { ...lfCache.get(userId), ...changes });
}

// Writes only the changed fields. Throws if the save fails or cannot be confirmed in time.
async function saveLfProfile(userId, changes, db = null) {
  const patch = { ...changes };
  const save = async () => {
    if (db) {
      await db.collection('aiko_lf_cards').doc(userId).set({
        userId,
        ...patch,
        updatedAt: new Date()
      }, { merge: true });
    }
    lfSaveCount++;
    if (!db && !lfCache.has(userId)) lfCache.set(userId, defaultLfProfile(userId));
    cacheLfChanges(userId, patch);
  };
  await withTimeout(save(), LF_DB_TIMEOUT_MS, 'LF profile save');
}

const LF_ERROR_TEXT = 'I could not reach the LF Card storage, so your change may not have been saved. Please try again in a minute.';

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

  let hasCustomBg = false;
  if (profile.customBg) {
    try {
      const bgImg = await loadImageSafe(profile.customBg);
      ctx.drawImage(bgImg, 0, 0, width, height);
      ctx.fillStyle = 'rgba(11, 9, 14, 0.58)';
      ctx.fillRect(0, 0, width, height);
      hasCustomBg = true;
    } catch (e) {}
  }

  if (!hasCustomBg) {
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
  }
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
    const avImg = await loadImageSafe(avUrl);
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
  // The card is still worth showing without these, so don't fail or wait long for them
  const optional = (promise, label) => withTimeout(promise, LF_STATS_TIMEOUT_MS, label).catch(err => {
    console.error('[LF Stats Error]', err?.message || err);
    return null;
  });
  const [levelData, stats] = await Promise.all([
    optional(getUserLevelData(member.id, member.user.username, db), 'Level read'),
    optional(loadUserFixedStats(db, member.id), 'Aura/IQ read')
  ]);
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
  const numericLevel = levelData ? levelData.level || 1 : 0;
  const displayLevel = roleLevelNum > numericLevel ? roleLevelDisplay : `${numericLevel || '?'}`;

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

  // Bottom-left watermark + Profile Views Counter
  ctx.textAlign = 'left';
  ctx.fillStyle = '#9ca3af';
  ctx.font = `14px ${CARD_FONT}`;
  ctx.fillText(`AniPedia Lifestyle Card  •  Views: ${(profile.views || 0).toLocaleString()}`, 44, height - 28);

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

  const circleImgs = await Promise.all(
    circleItems.map(item => (item.imgUrl ? loadImageSafe(item.imgUrl).catch(() => null) : Promise.resolve(null)))
  );

  const circleY = 434;
  const circleR = 44;
  for (let idx = 0; idx < circleItems.length; idx++) {
    const item = circleItems[idx];
    const img = circleImgs[idx];
    ctx.save();
    ctx.beginPath();
    ctx.arc(item.cx, circleY, circleR, 0, Math.PI * 2);
    ctx.clip();
    if (img) {
      ctx.drawImage(img, item.cx - circleR, circleY - circleR, circleR * 2, circleR * 2);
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

  return { buffer: canvas.toBuffer('image/png'), ext: 'png' };
}

async function handleLfCommand(message, client, db, sendContainer) {
  try {
    return await runLfCommand(message, client, db, sendContainer);
  } catch (err) {
    console.error('[LF Command Error]', err?.message || err);
    if (isHopeless(err)) return true;
    await sendContainer(message, 'Something went wrong with your LF Card. If you were changing it, it may not have been saved. Please try again in a minute.').catch(() => {});
    return true;
  }
}

async function runLfCommand(message, client, db, sendContainer) {
  if (!message || !message.guild || message.author.bot) return false;

  const trimmed = (message.content || '').trim();
  const clean = trimmed.replace(/^[<-]/, '').trim();
  const args = clean.split(/\s+/);
  const cmd = (args[0] || '').toLowerCase();

  const lfCmds = new Set([
    'setuplf', 'setname', 'setbio', 'setanime', 'setchar', 'setcharacter',
    'setbestie', 'setbday', 'setbirthday', 'setdm', 'setcontinent', 'setregion',
    'setinfo', 'setspecial', 'setgender', 'settheme', 'setcardbg', 'lfcardbg', 'lf',
    'boosterperks', 'serverboosterperks', 'boosterperk'
  ]);
  if (!lfCmds.has(cmd)) return false;

  const authorId = message.author.id;
  if (LF_TEST_MODE && authorId !== MASTER_USER_ID) {
    await sendContainer(message, 'Sorry, the Lifestyle Card is currently in private testing.');
    return true;
  }

  if (cmd === 'boosterperks' || cmd === 'serverboosterperks' || cmd === 'boosterperk') {
    const isAdmin = authorId === MASTER_USER_ID || message.member?.permissions?.has(PermissionFlagsBits.Administrator);
    if (!isAdmin) {
      await sendContainer(message, 'Only administrators can post the Server Booster Perks panel.');
      return true;
    }
    await message.delete().catch(() => {});
    await sendContainer(message.channel, {
      description:
        `## AniPedia Server Booster Perks\n` +
        `> *Boost the server to unlock exclusive custom features across AniPedia.*\n\n` +
        `**1. Private Nitro Voice Channels**\n` +
        `• Create your own VC with \`<privatevc\` or by joining <#1579390305147555851>\n` +
        `• Manage everything via \`<buttonvc\` (Public/Private mode, Join Requests, Mute All, Rename, Limit, Status, Permit/Kick, Transfer)\n` +
        `• VC text chat is visible only to members inside the VC\n` +
        `• Auto-deletes 10 seconds after the owner leaves\n\n` +
        `**2. Custom LF Card Background**\n` +
        `• Set up your card in <#1586459263843438632>\n` +
        `• Attach any image with \`<setcardbg\` or \`<lfcardbg\` in <#1583435845552181378>\n` +
        `• Reset to the default Red/Pink theme anytime with \`<setcardbg reset\`\n\n` +
        `**3. Exclusive Booster Status**\n` +
        `• **Server Booster** role & distinct profile presence\n` +
        `• Priority access to upcoming custom Avatar, IQ & Aura card designs`,
      footer: 'AniPedia • Server Booster Perks'
    });
    return true;
  }

  if (cmd === 'setuplf') {
    if (authorId !== MASTER_USER_ID) {
      await sendContainer(message, 'Only Master can post the LF Setup panel.');
      return true;
    }
    const targetCh = message.guild.channels.cache.get(LF_SETUP_CHANNEL_ID) || message.channel;
    const row1 = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('lf_open_profile').setLabel('Edit Profile').setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId('lf_open_anime').setLabel('Set Anime & Char').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId('lf_open_bestie').setLabel('Set Bestie').setStyle(ButtonStyle.Secondary)
    );
    const row2 = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('lf_open_prefs').setLabel('DMs & Theme').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId('lf_preview').setLabel('Preview LF Card').setStyle(ButtonStyle.Success)
    );
    await sendContainer(targetCh, {
      description:
        `## Create Your AniPedia Lifestyle Card\n` +
        `> *Set up your personal **LF Card** privately — nobody else can see your setup.*\n\n` +
        `**• Edit Profile** — Name, Bio, Birthday, Region & Special Info\n` +
        `**• Set Anime & Char** — Searches AniList automatically\n` +
        `**• Set Bestie** — Pick your Bestie in 1 click\n` +
        `**• DMs & Theme** — Choose Open/Closed DMs & Male/Female card theme\n` +
        `**• Preview LF Card** — View your card privately anytime\n\n` +
        `When you are done, run \`<lf\` in <#1568586444979703818> to display your card.`,
      footer: 'AniPedia Lifestyle Card • Private Setup',
      components: [row1, row2]
    });
    if (targetCh !== message.channel) {
      await sendContainer(message, `Posted interactive LF setup panel in <#${targetCh.id}>.`);
    }
    return true;
  }

  // Server Booster Custom Card Background (<setcardbg / <lfcardbg) in #pay-to-win only
  if (cmd === 'setcardbg' || cmd === 'lfcardbg') {
    if (message.channel.id !== PAY_TO_WIN_CHANNEL_ID && authorId !== MASTER_USER_ID) {
      await sendContainer(message, `Please use \`<${cmd}\` inside <#${PAY_TO_WIN_CHANNEL_ID}>.`);
      return true;
    }
    if (!isNitroBooster(message.member)) {
      await sendContainer(message, 'Sorry, this feature is not available for every member.');
      return true;
    }
    const changes = {};
    if ((args[1] || '').toLowerCase() === 'reset') {
      changes.customBg = '';
      await saveLfProfile(authorId, changes, db);
      await sendContainer(message, `<@${authorId}> • Reset your LF Card background to the default theme.`);
      return true;
    }
    const attached = message.attachments?.first();
    if (!attached || !attached.contentType?.startsWith('image/')) {
      await sendContainer(message, `Usage: Attach an image with \`<${cmd}\` (or type \`<${cmd} reset\` to remove).`);
      return true;
    }
    try {
      const bgImg = await loadImage(attached.url);
      const bgCanvas = createCanvas(1024, 576);
      const bgCtx = bgCanvas.getContext('2d');
      bgCtx.drawImage(bgImg, 0, 0, 1024, 576);
      const bgBuf = bgCanvas.toBuffer('image/jpeg', 85);
      changes.customBg = `data:image/jpeg;base64,${bgBuf.toString('base64')}`;
    } catch (err) {
      console.error('Custom BG encode error:', err?.message || err);
      changes.customBg = attached.url;
    }
    await saveLfProfile(authorId, changes, db);
    await sendContainer(message, `<@${authorId}> • Saved your custom Server Booster LF Card background. Run \`<lf\` to see it.`);
    return true;
  }

  const changes = {};

  if (cmd === 'setname') {
    const val = args.slice(1).join(' ').trim().slice(0, 30);
    if (!val) {
      await sendContainer(message, 'Usage: `<setname <your name>`');
      return true;
    }
    changes.name = val;
    await saveLfProfile(authorId, changes, db);
    await sendContainer(message, `LF Card name set to **${val}**.`);
    return true;
  }

  if (cmd === 'setbio') {
    const val = args.slice(1).join(' ').trim().slice(0, 140);
    if (!val) {
      await sendContainer(message, 'Usage: `<setbio <your bio>`');
      return true;
    }
    changes.bio = val;
    await saveLfProfile(authorId, changes, db);
    await sendContainer(message, `LF Card bio updated.`);
    return true;
  }

  if (cmd === 'setgender' || cmd === 'settheme') {
    const val = (args[1] || '').toLowerCase();
    if (!['male', 'female', 'red', 'pink'].includes(val)) {
      await sendContainer(message, 'Usage: `<setgender male` (Red) or `<setgender female` (Pink).');
      return true;
    }
    changes.theme = (val === 'female' || val === 'pink') ? 'female' : 'male';
    await saveLfProfile(authorId, changes, db);
    await sendContainer(message, `LF Card theme set to **${changes.theme === 'female' ? 'Pink (Female)' : 'Red (Male)'}**.`);
    return true;
  }

  if (cmd === 'setbestie') {
    const target = message.mentions.members.first();
    if (!target || target.user.bot || target.id === authorId) {
      await sendContainer(message, 'Usage: `<setbestie @user`');
      return true;
    }
    changes.bestieId = target.id;
    await saveLfProfile(authorId, changes, db);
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
    changes.birthday = formatted;
    await saveLfProfile(authorId, changes, db);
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
    changes.dmStatus = status;
    await saveLfProfile(authorId, changes, db);
    await sendContainer(message, `LF Card DM status set to **${status}**.`);
    return true;
  }

  if (cmd === 'setcontinent' || cmd === 'setregion') {
    const val = args.slice(1).join(' ').trim().slice(0, 24);
    if (!val) {
      await sendContainer(message, 'Usage: `<setcontinent Asia` (or Europe, North America, etc.)');
      return true;
    }
    changes.continent = val;
    await saveLfProfile(authorId, changes, db);
    await sendContainer(message, `LF Card continent set to **${val}**.`);
    return true;
  }

  if (cmd === 'setinfo' || cmd === 'setspecial') {
    const val = args.slice(1).join(' ').trim().slice(0, 60);
    if (!val) {
      await sendContainer(message, 'Usage: `<setinfo <short special note>`');
      return true;
    }
    changes.specialInfo = val;
    await saveLfProfile(authorId, changes, db);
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
        changes.animeName = query || 'Custom Anime';
        changes.animeImage = attached.url;
      } else {
        changes.charName = query || 'Custom Character';
        changes.charImage = attached.url;
      }
      await saveLfProfile(authorId, changes, db);
      await sendContainer(message, `Saved your custom ${isAnime ? 'anime' : 'character'} (**${isAnime ? changes.animeName : changes.charName}**) with your attached image.`);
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
        ? `Please create your LF card in <#${LF_SETUP_CHANNEL_ID}> using the **Edit Profile** and **Set Anime & Char** buttons.`
        : `<@${targetMember.id}> has not created their LF card yet. They can create it at <#${LF_SETUP_CHANNEL_ID}>.`;
      await sendContainer(message, msgText);
      return true;
    }

    // Increment Profile Views Counter when another member views <lf @user (10m cooldown per viewer)
    if (authorId !== targetMember.id) {
      const viewKey = `${authorId}_${targetMember.id}`;
      const lastView = lfViewCooldowns.get(viewKey) || 0;
      if (Date.now() - lastView >= 10 * 60 * 1000) {
        lfViewCooldowns.set(viewKey, Date.now());
        targetProfile.views = (targetProfile.views || 0) + 1;
        saveLfProfile(targetMember.id, { views: targetProfile.views }, db)
          .catch(err => console.error('[LF Views Error]', err?.message || err));
      }
    }

    if (drawingFor.has(`lf_${authorId}`)) return true;
    drawingFor.add(`lf_${authorId}`);
    try {
      if (message.channel.sendTyping) message.channel.sendTyping().catch(() => {});
      const { buffer, ext } = await withTimeout(
        generateLfCard(targetMember, targetProfile, message.guild, db),
        LF_PREVIEW_TIMEOUT_MS,
        'LF card'
      );
      const attachment = new AttachmentBuilder(buffer, { name: `lf_${targetMember.id}.${ext}` });
      await message.reply({ files: [attachment] });
    } finally {
      drawingFor.delete(`lf_${authorId}`);
    }
    return true;
  }

  return false;
}

async function handleLfButton(interaction, db) {
  try {
    return await runLfButton(interaction, db);
  } catch (err) {
    console.error('[LF Button Error]', err?.message || err);
    // The click has expired or Discord is limiting us, so another reply would fail too
    if (isHopeless(err)) return true;
    const id = interaction.customId || '';
    const isRead = id.startsWith('lf_open_');
    const payload = buildContainer({
      description: isRead ? 'I could not load your LF Card right now. Please try again in a minute.' : LF_ERROR_TEXT,
      ephemeral: true
    });
    if (id === 'lf_open_prefs' && interaction.deferred) {
      await interaction.editReply(buildContainer({ description: 'I could not load your LF Card right now. Please try again in a minute.' })).catch(() => {});
    } else if (interaction.deferred || interaction.replied) {
      await interaction.followUp(payload).catch(() => {});
    } else {
      await interaction.reply(payload).catch(() => {});
    }
    return true;
  }
}

async function runLfButton(interaction, db) {
  const id = interaction.customId || '';
  if (!id.startsWith('lf_')) return false;

  const userId = interaction.user.id;
  if (LF_TEST_MODE && userId !== MASTER_USER_ID) {
    await interaction.reply(buildContainer({ description: 'Sorry, the Lifestyle Card is currently in private testing.', ephemeral: true }));
    return true;
  }

  // Open Profile Modal (Name, Bio, Birthday, Region, Special Info)
  if (id === 'lf_open_profile') {
    const profile = lfCache.get(userId) || {};
    if (!lfCache.has(userId)) getLfProfile(userId, db).catch(() => {});
    const modal = new ModalBuilder()
      .setCustomId(lfCache.has(userId) ? 'lf_modal_profile' : 'lf_modal_profile_blank')
      .setTitle('Edit Your Lifestyle Card')
      .addComponents(
        new ActionRowBuilder().addComponents(
          new TextInputBuilder().setCustomId('lf_name').setLabel('Display Name').setStyle(TextInputStyle.Short).setMaxLength(30).setValue(profile.name || '').setRequired(true)
        ),
        new ActionRowBuilder().addComponents(
          new TextInputBuilder().setCustomId('lf_bio').setLabel('Bio').setStyle(TextInputStyle.Short).setMaxLength(140).setValue(profile.bio || '').setRequired(true)
        ),
        new ActionRowBuilder().addComponents(
          new TextInputBuilder().setCustomId('lf_bday').setLabel('Birthday (e.g. 24-12 or Dec 24)').setStyle(TextInputStyle.Short).setMaxLength(20).setValue(profile.birthday || '').setRequired(false)
        ),
        new ActionRowBuilder().addComponents(
          new TextInputBuilder().setCustomId('lf_region').setLabel('Continent / Region (e.g. Asia)').setStyle(TextInputStyle.Short).setMaxLength(24).setValue(profile.continent || '').setRequired(false)
        ),
        new ActionRowBuilder().addComponents(
          new TextInputBuilder().setCustomId('lf_info').setLabel('Special Info').setStyle(TextInputStyle.Short).setMaxLength(60).setValue(profile.specialInfo || '').setRequired(false)
        )
      );
    await interaction.showModal(modal);
    return true;
  }

  // Open Anime & Character Modal
  if (id === 'lf_open_anime') {
    const profile = lfCache.get(userId) || {};
    if (!lfCache.has(userId)) getLfProfile(userId, db).catch(() => {});
    const modal = new ModalBuilder()
      .setCustomId('lf_modal_anime')
      .setTitle('Set Favorite Anime & Character')
      .addComponents(
        new ActionRowBuilder().addComponents(
          new TextInputBuilder().setCustomId('lf_anime').setLabel('Favorite Anime Name').setStyle(TextInputStyle.Short).setMaxLength(60).setValue(profile.animeName || '').setRequired(true)
        ),
        new ActionRowBuilder().addComponents(
          new TextInputBuilder().setCustomId('lf_char').setLabel('Favorite Character Name').setStyle(TextInputStyle.Short).setMaxLength(60).setValue(profile.charName || '').setRequired(true)
        )
      );
    await interaction.showModal(modal);
    return true;
  }

  // Open Bestie UserSelectMenu
  if (id === 'lf_open_bestie') {
    const row = new ActionRowBuilder().addComponents(
      new UserSelectMenuBuilder().setCustomId('lf_select_bestie').setPlaceholder('Select your Bestie').setMinValues(1).setMaxValues(1)
    );
    await interaction.reply(buildContainer({
      title: 'Select Your Bestie',
      description: 'Pick your Bestie from the menu below (only you can see this).',
      components: [row],
      ephemeral: true
    }));
    return true;
  }

  // Open DMs & Theme Buttons
  if (id === 'lf_open_prefs') {
    const profile = lfCache.get(userId) || {};
    if (!lfCache.has(userId)) getLfProfile(userId, db).catch(() => {});
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('lf_pref_dm_open').setLabel('DMs: Open').setStyle(profile.dmStatus === 'Open' ? ButtonStyle.Success : ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId('lf_pref_dm_closed').setLabel('DMs: Closed').setStyle(profile.dmStatus === 'Closed' ? ButtonStyle.Danger : ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId('lf_pref_theme_male').setLabel('Male').setStyle(profile.theme !== 'female' ? ButtonStyle.Primary : ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId('lf_pref_theme_female').setLabel('Female').setStyle(profile.theme === 'female' ? ButtonStyle.Primary : ButtonStyle.Secondary)
    );
    await interaction.reply(buildContainer({
      title: 'DMs & Card Theme',
      description: `Current: DMs **${profile.dmStatus || 'Not Set'}** | Theme **${profile.theme === 'female' ? 'Female' : 'Male'}**`,
      components: [row],
      ephemeral: true
    }));
    return true;
  }

  if (id.startsWith('lf_pref_')) {
    await interaction.deferUpdate();
    const changes = {};
    if (id === 'lf_pref_dm_open') changes.dmStatus = 'Open';
    else if (id === 'lf_pref_dm_closed') changes.dmStatus = 'Closed';
    else if (id === 'lf_pref_theme_male') changes.theme = 'male';
    else if (id === 'lf_pref_theme_female') changes.theme = 'female';
    await saveLfProfile(userId, changes, db);
    const profile = await getLfProfile(userId, db);

    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('lf_pref_dm_open').setLabel('DMs: Open').setStyle(profile.dmStatus === 'Open' ? ButtonStyle.Success : ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId('lf_pref_dm_closed').setLabel('DMs: Closed').setStyle(profile.dmStatus === 'Closed' ? ButtonStyle.Danger : ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId('lf_pref_theme_male').setLabel('Male').setStyle(profile.theme !== 'female' ? ButtonStyle.Primary : ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId('lf_pref_theme_female').setLabel('Female').setStyle(profile.theme === 'female' ? ButtonStyle.Primary : ButtonStyle.Secondary)
    );
    await interaction.editReply(buildContainer({
      title: 'DMs & Card Theme Updated',
      description: `Current: DMs **${profile.dmStatus || 'Not Set'}** | Theme **${profile.theme === 'female' ? 'Female' : 'Male'}**`,
      components: [row]
    }));
    return true;
  }

  // Ephemeral Preview
  if (id === 'lf_preview') {
    if (drawingFor.has(userId)) {
      await interaction.reply(buildContainer({ description: 'Your card is still being drawn, one moment.', ephemeral: true }));
      return true;
    }
    drawingFor.add(userId);
    try {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const profile = await getLfProfile(userId, db, LF_MODAL_READ_TIMEOUT_MS);
      if (!isLfComplete(profile)) {
        await interaction.editReply({
          content: 'Please complete **Edit Profile** and **Set Anime & Char** first.'
        });
        return true;
      }
      const fullMember = interaction.guild?.members?.cache.get(userId)
        || await interaction.guild?.members?.fetch(userId).catch(() => null)
        || interaction.member;
      const { buffer, ext } = await withTimeout(
        generateLfCard(fullMember, profile, interaction.guild, db),
        LF_PREVIEW_TIMEOUT_MS,
        'LF preview'
      );
      const attachment = new AttachmentBuilder(buffer, { name: `lf_preview.${ext}` });
      await interaction.editReply({ files: [attachment] });
    } catch (err) {
      console.error('[LF Preview Error]', err?.message || err);
      if (isHopeless(err)) return true;
      await interaction.editReply({
        content: 'Could not generate your LF Card preview right now. Please try again.'
      }).catch(() => {});
    } finally {
      drawingFor.delete(userId);
    }
    return true;
  }

  // Confirm AniList Match (single or both)
  if (id.startsWith('lf_confirm_') || id.startsWith('lf_cancel_')) {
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

    if (!isConfirm) {
      pendingSelections.delete(token);
      await interaction.update({
        embeds: [
          new EmbedBuilder()
            .setColor(0xff5ca8)
            .setTitle('Cancelled')
            .setDescription('Selection cancelled.')
        ],
        components: []
      });
      return true;
    }

    const savePatch = pending.type === 'both'
      ? {
          animeName: pending.animeName,
          animeImage: pending.animeImage,
          charName: pending.charName,
          charImage: pending.charImage
        }
      : pending.type === 'anime'
        ? { animeName: pending.name, animeImage: pending.imageUrl }
        : { charName: pending.name, charImage: pending.imageUrl };
    cacheLfChanges(pending.userId, savePatch);
    saveLfProfile(pending.userId, savePatch, db).catch(err => console.error('[LF Confirm Save Error]', err?.message || err));

    const savedDesc = pending.type === 'both'
      ? `Saved **${pending.animeName}** and **${pending.charName}** to your LF Card.`
      : `Set favorite ${pending.type === 'anime' ? 'anime' : 'character'} to **${pending.name}**.`;
    pendingSelections.delete(token);

    await interaction.update({
      embeds: [
        new EmbedBuilder()
          .setColor(0xff5ca8)
          .setTitle('Saved to LF Card')
          .setDescription(savedDesc)
          .setFooter({ text: 'AniPedia Lifestyle Card' })
      ],
      components: []
    });
    return true;
  }

  return false;
}

async function handleLfModal(interaction, db) {
  const id = interaction.customId || '';
  if (!id.startsWith('lf_modal_')) return false;

  try {
  const userId = interaction.user.id;

  if (id === 'lf_modal_profile' || id === 'lf_modal_profile_blank') {
    const changes = {};
    changes.name = interaction.fields.getTextInputValue('lf_name').trim().slice(0, 30);
    changes.bio = interaction.fields.getTextInputValue('lf_bio').trim().slice(0, 140);
    const rawBday = interaction.fields.getTextInputValue('lf_bday').trim();
    if (rawBday) {
      const fmt = formatBirthdayInput(rawBday);
      if (fmt) changes.birthday = fmt;
    }
    const rawRegion = interaction.fields.getTextInputValue('lf_region').trim();
    if (rawRegion) changes.continent = rawRegion.slice(0, 24);
    const rawInfo = interaction.fields.getTextInputValue('lf_info').trim();
    // An empty box only means "remove it" if the form showed what was saved
    if (rawInfo || id === 'lf_modal_profile') changes.specialInfo = rawInfo.slice(0, 60);

    cacheLfChanges(userId, changes);
    saveLfProfile(userId, changes, db).catch(err => console.error('[LF Profile Save Error]', err?.message || err));
    await interaction.reply(buildContainer({
      title: 'Profile Saved',
      description: 'Your LF Card profile details have been saved privately.',
      ephemeral: true
    }));
    return true;
  }

  if (id === 'lf_modal_anime') {
    const animeQuery = interaction.fields.getTextInputValue('lf_anime').trim();
    const charQuery = interaction.fields.getTextInputValue('lf_char').trim();

    const [animeMatch, charMatch] = await withTimeout(
      Promise.all([
        searchAniListAnime(animeQuery),
        searchAniListCharacter(charQuery)
      ]),
      1800,
      'AniList quick search'
    ).catch(() => [null, null]);

    const animeName = animeMatch?.name || animeQuery;
    const animeImage = animeMatch?.imageUrl || '';
    const charName = charMatch?.name || charQuery;
    const charImage = charMatch?.imageUrl || '';

    const token = `both_${Date.now()}_${userId}`;
    pendingSelections.set(token, {
      userId,
      type: 'both',
      animeName,
      animeImage,
      charName,
      charImage
    });

    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`lf_confirm_${token}`).setLabel('Confirm').setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`lf_cancel_${token}`).setLabel('Cancel').setStyle(ButtonStyle.Danger)
    );

    const embed = new EmbedBuilder()
      .setColor(0xff5ca8)
      .setTitle('AniList Matches')
      .setDescription(
        `• **Favorite Anime:** ${animeName}${animeMatch ? '' : ' *(no cover found)*'}\n` +
        `• **Favorite Character:** ${charName}${charMatch ? '' : ' *(no image found)*'}\n\n` +
        `Click **Confirm** to save both to your LF Card.`
      );
    if (charImage || animeImage) {
      embed.setImage(charImage || animeImage);
    }

    await interaction.reply({ embeds: [embed], components: [row], flags: MessageFlags.Ephemeral });
    return true;
  }

  return false;
  } catch (err) {
    console.error('[LF Modal Error]', err?.message || err);
    if (isHopeless(err)) return true;
    if (interaction.deferred || interaction.replied) {
      await interaction.editReply({
        content: 'Something went wrong while saving your LF Card. Please try again.'
      }).catch(() => {});
    } else {
      await interaction.reply({
        content: 'Something went wrong while saving your LF Card. Please try again.',
        flags: MessageFlags.Ephemeral
      }).catch(() => {});
    }
    return true;
  }
}

async function handleLfSelect(interaction, db) {
  if (interaction.customId !== 'lf_select_bestie') return false;
  const userId = interaction.user.id;
  const selectedId = interaction.values?.[0];

  if (!selectedId || selectedId === userId) {
    await interaction.reply(buildContainer({ description: 'Please choose someone else as your Bestie.', ephemeral: true }));
    return true;
  }

  const target = interaction.guild?.members.cache.get(selectedId) || await interaction.guild?.members.fetch(selectedId).catch(() => null);
  if (target?.user?.bot) {
    await interaction.reply(buildContainer({ description: 'You cannot select a bot as your Bestie.', ephemeral: true }));
    return true;
  }

  cacheLfChanges(userId, { bestieId: selectedId });
  saveLfProfile(userId, { bestieId: selectedId }, db).catch(err => console.error('[LF Bestie Error]', err?.message || err));

  await interaction.update(buildContainer({
    title: 'Bestie Updated',
    description: `Your LF Card Bestie is now <@${selectedId}>.`
  }));
  return true;
}

module.exports = {
  handleLfCommand,
  handleLfButton,
  handleLfModal,
  handleLfSelect,
  LF_TEST_MODE,
  LF_SETUP_CHANNEL_ID,
  PAY_TO_WIN_CHANNEL_ID
};
