const { EmbedBuilder, AttachmentBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, ComponentType } = require('discord.js');
const { createCanvas, loadImage } = require('@napi-rs/canvas');
const fs = require('fs');
const path = require('path');

// ==========================================
// CONFIGURATION & CONSTANTS (MATCHING WABBITBOT EXACTLY)
// ==========================================
const MASTER_USER_ID = '1013822181379162142';
const TESTING_CHANNEL_ID = '1555229239727493150';
const DEFAULT_ANNOUNCE_CHANNEL_NAME = 'rank-check';

// Testing Mode Flag:
// When true, automatic message XP & level effects are strictly limited to testing channel & Master
let LEVELING_TEST_MODE = true;

// XP Math: Linear Curve with Factor 200
// Next Level XP required for Level L = L * 200
// Level 1 -> 200 XP
// Level 71 -> 14,200 XP
// Level 100 -> 20,000 XP
// Level 102 -> 20,400 XP
const CURVE_FACTOR = 200;

// Message XP Settings
const MIN_MESSAGE_XP = 30;
const MAX_MESSAGE_XP = 40;
const MESSAGE_XP_COOLDOWN_MS = 60 * 1000; // 1 minute cooldown

// Voice XP Settings (every 30 seconds)
const VOICE_XP_UNMUTED = 10; // Talking / mic open (2+ humans, not deafened)
const VOICE_XP_MUTED_MIN = 2; // Muted but listening (not deafened)
const VOICE_XP_MUTED_MAX = 3;

// Excluded Category IDs (e.g., Bot Commands Category)
const EXCLUDED_XP_CATEGORY_IDS = new Set([
  '1518193783399776407'
]);

// Blacklisted channels from gaining XP
const NO_XP_CHANNELS = new Set([
  'staff-chat',
  'rank-check',
  'art',
  'manga-pannels',
  'pokemon',
  'owo',
  'mudae',
  'nekotina',
  'bot-setup',
  'playlists'
]);

// Milestone Level Roles to auto-grant (Stack role rewards = ON)
const LEVEL_ROLE_TIERS = [
  { minLevel: 60, name: 'Level 60+' },
  { minLevel: 50, name: 'Level 50+' },
  { minLevel: 40, name: 'Level 40+' },
  { minLevel: 30, name: 'Level 30+' },
  { minLevel: 20, name: 'Level 20+' },
  { minLevel: 10, name: 'Level 10+' },
  { minLevel: 5,  name: 'Level 5+'  }
];

// In-memory cache for ultra-fast access
const userLevelsCache = new Map();
const userXpCooldowns = new Map();
let cachedGetAikoEmojis = null;
let voiceXpInterval = null;

function getCurrentWeekKey(now = new Date()) {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() - day + 1);
  return d.toISOString().slice(0, 10);
}

function syncWeeklyBucket(data) {
  const currentWeek = getCurrentWeekKey();
  if (data.weekKey !== currentWeek) {
    data.weekKey = currentWeek;
    data.weeklyXp = 0;
  }
  return data;
}

/**
 * Calculates XP required to advance from level to level + 1
 */
function getXpNeededForNextLevel(level) {
  const lvl = Math.max(1, level);
  return lvl * CURVE_FACTOR;
}

/**
 * Calculates cumulative total XP up to level
 */
function getTotalXpForLevel(level) {
  if (level <= 1) return 0;
  // sum_{i=1}^{level-1} (i * 200) = 100 * level * (level - 1)
  return 100 * level * (level - 1);
}

/**
 * Gets or initializes user leveling data
 */
async function getUserLevelData(userId, username = 'Unknown', db = null) {
  if (userLevelsCache.has(userId)) {
    return userLevelsCache.get(userId);
  }

  let data = {
    userId,
    username,
    level: 1,
    currentXp: 0,
    totalXp: 0,
    weeklyXp: 0,
    weekKey: getCurrentWeekKey(),
    messagesCount: 0,
    voiceSeconds: 0,
    lastXpTimestamp: 0
  };

  if (db) {
    try {
      const doc = await db.collection('user_levels').doc(userId).get();
      if (doc.exists) {
        data = { ...data, ...doc.data() };
      }
    } catch (err) {
      console.error(`[Leveling] Error loading data for ${userId}:`, err.message);
      // don't cache level 1 here, the next save would overwrite their real level
      throw new Error('Could not load level data, please try again.');
    }
  }

  syncWeeklyBucket(data);
  userLevelsCache.set(userId, data);
  return data;
}

/**
 * Saves user level data to cache and Firestore
 */
async function saveUserLevelData(userId, data, db = null) {
  userLevelsCache.set(userId, data);
  if (db) {
    try {
      await db.collection('user_levels').doc(userId).set({
        ...data,
        lastUpdated: new Date()
      }, { merge: true });
    } catch (err) {
      console.error(`[Leveling] Error saving data for ${userId}:`, err.message);
    }
  }
}

/**
 * Grants matching level milestone roles to member
 * NOTE: Auto-granting roles is disabled for now during the testing phase
 */
async function syncMemberLevelRoles(member, currentLevel) {
  // Disabled per instructions during testing phase
  return [];
}

/**
 * Sends the level up notification in clean Image 4 style:
 * <:aiko1:...> **Level Up!**
 * @user **reached level X!**
 */
async function sendLevelUpNotification(guild, member, newLevel, sendContainer, channelOverride = null) {
  let targetChannel = channelOverride;
  if (!targetChannel) {
    if (LEVELING_TEST_MODE) {
      targetChannel = guild.channels.cache.get(TESTING_CHANNEL_ID);
    } else {
      targetChannel = guild.channels.cache.find(c => c.name === DEFAULT_ANNOUNCE_CHANNEL_NAME);
    }
  }

  let aikoEmoji = '🌸';
  if (typeof cachedGetAikoEmojis === 'function' && guild) {
    try {
      const emojis = await cachedGetAikoEmojis(guild);
      if (emojis?.aiko1) aikoEmoji = emojis.aiko1;
    } catch (err) {}
  }

  const levelUpContent = `${aikoEmoji} **Level Up!**\n${member} **reached level ${newLevel}!**`;

  if (targetChannel && typeof targetChannel.send === 'function') {
    await targetChannel.send({ content: levelUpContent }).catch(() => {});
  }
}

/**
 * Checks whether a channel is excluded from earning XP
 */
function isExcludedXpChannel(channel) {
  if (!channel) return true;
  const channelName = (channel.name || '').toLowerCase();
  if (NO_XP_CHANNELS.has(channelName)) return true;
  if (EXCLUDED_XP_CATEGORY_IDS.has(channel.parentId)) return true;
  if (channel.parent?.parentId && EXCLUDED_XP_CATEGORY_IDS.has(channel.parent.parentId)) return true;
  return false;
}

/**
 * Awards XP to a user and handles level-up + notifications
 */
async function awardXpToMember(member, xpAwarded, db, sendContainer, announceChannel = null, extraUpdates = {}) {
  const userId = member.id;
  const username = member.user?.username || 'Unknown';
  const userData = await getUserLevelData(userId, username, db);
  syncWeeklyBucket(userData);

  userData.username = username;
  for (const [k, v] of Object.entries(extraUpdates)) {
    userData[k] = v;
  }

  if (xpAwarded > 0) {
    userData.currentXp = (userData.currentXp || 0) + xpAwarded;
    userData.totalXp = (userData.totalXp || 0) + xpAwarded;
    userData.weeklyXp = (userData.weeklyXp || 0) + xpAwarded;
  }

  let xpRequired = getXpNeededForNextLevel(userData.level);
  let leveledUp = false;

  while (userData.currentXp >= xpRequired) {
    userData.currentXp -= xpRequired;
    userData.level += 1;
    leveledUp = true;
    xpRequired = getXpNeededForNextLevel(userData.level);
  }

  await saveUserLevelData(userId, userData, db);

  if (leveledUp) {
    await syncMemberLevelRoles(member, userData.level);
    await sendLevelUpNotification(member.guild, member, userData.level, sendContainer, announceChannel);
  }

  return userData;
}

/**
 * Processes message XP awards
 */
async function handleMessageXp(message, db, client, sendContainer) {
  if (!message || !message.guild || message.author.bot) return;

  const authorId = message.author.id;
  const channel = message.channel;

  // Test mode isolation: only test channel and Master
  if (LEVELING_TEST_MODE) {
    if (channel.id !== TESTING_CHANNEL_ID || authorId !== MASTER_USER_ID) {
      return;
    }
  }

  // Category & channel blacklist check
  if (isExcludedXpChannel(channel)) return;

  const userData = await getUserLevelData(authorId, message.author.username, db);
  userData.messagesCount = (userData.messagesCount || 0) + 1;

  // Cooldown check for XP reward
  const now = Date.now();
  const lastXp = userXpCooldowns.get(authorId) || userData.lastXpTimestamp || 0;
  if (now - lastXp < MESSAGE_XP_COOLDOWN_MS) {
    userLevelsCache.set(authorId, userData);
    return;
  }

  const xpAwarded = Math.floor(Math.random() * (MAX_MESSAGE_XP - MIN_MESSAGE_XP + 1)) + MIN_MESSAGE_XP;
  userXpCooldowns.set(authorId, now);

  await awardXpToMember(
    message.member || { id: authorId, user: message.author, guild: message.guild },
    xpAwarded,
    db,
    sendContainer,
    channel,
    { lastXpTimestamp: now, messagesCount: userData.messagesCount }
  );
}

/**
 * Starts the 30-second Voice Chat XP loop
 * - Unmuted (mic open, not deafened): 10 XP / 30s
 * - Muted (not deafened): 2-3 XP / 30s
 * - Deafened / AFK VC / Excluded Category: 0 XP
 */
function initLevelingFeature(client, db, sendContainer, getAikoEmojis) {
  if (typeof getAikoEmojis === 'function') {
    cachedGetAikoEmojis = getAikoEmojis;
  }
  if (voiceXpInterval) clearInterval(voiceXpInterval);

  voiceXpInterval = setInterval(async () => {
    try {
      for (const guild of client.guilds.cache.values()) {
        for (const channel of guild.channels.cache.values()) {
          if (!channel.isVoiceBased()) continue;
          if (guild.afkChannelId && channel.id === guild.afkChannelId) continue;
          if (isExcludedXpChannel(channel)) continue;

          const humanMembers = Array.from(channel.members.values()).filter(m => !m.user.bot);
          if (!LEVELING_TEST_MODE && humanMembers.length < 2) continue;

          for (const member of humanMembers) {
            if (LEVELING_TEST_MODE && member.id !== MASTER_USER_ID) continue;

            const v = member.voice;
            if (!v || v.deaf || v.selfDeaf || v.suppress) continue;

            const isUnmuted = !v.mute && !v.selfMute;
            const xpAwarded = isUnmuted
              ? VOICE_XP_UNMUTED
              : Math.floor(Math.random() * (VOICE_XP_MUTED_MAX - VOICE_XP_MUTED_MIN + 1)) + VOICE_XP_MUTED_MIN;

            const current = await getUserLevelData(member.id, member.user.username, db);
            const nextVoiceSeconds = (current.voiceSeconds || 0) + 30;
            const testChannel = LEVELING_TEST_MODE ? guild.channels.cache.get(TESTING_CHANNEL_ID) : null;

            await awardXpToMember(member, xpAwarded, db, sendContainer, testChannel, {
              voiceSeconds: nextVoiceSeconds
            });
          }
        }
      }
    } catch (err) {
      console.error('[Leveling] Voice XP tick error:', err.message);
    }
  }, 30 * 1000);

  console.log('[Leveling] Voice XP & Weekly tracking initialized.');
}

/**
 * Master Command: <level [@user] [level]>
 * Directly increases or sets a user's level and triggers the level-up notification
 */
async function handleLevelCommand(message, client, db, sendContainer) {
  const authorId = message.author.id;
  if (authorId !== MASTER_USER_ID) {
    await sendContainer(message, `<@${authorId}> • Access Denied. Only Master <@${MASTER_USER_ID}> can adjust member levels.`);
    return;
  }

  if (LEVELING_TEST_MODE && message.channel.id !== TESTING_CHANNEL_ID) {
    await sendContainer(message, `<@${authorId}> • Leveling testing is currently restricted to <#${TESTING_CHANNEL_ID}>.`);
    return;
  }

  const content = message.content.replace(/^<level\s*/i, '').trim();
  const mentionedMember = message.mentions.members.first() || message.member;
  const targetId = mentionedMember.id;
  const targetUsername = mentionedMember.user.username;

  // Parse if a specific level number was passed
  const cleanArgs = content.replace(new RegExp(`<@!?${targetId}>`, 'g'), '').trim();
  const numberMatch = cleanArgs.match(/\b\d+\b/);

  const userData = await getUserLevelData(targetId, targetUsername, db);
  let newLevel;

  if (numberMatch) {
    newLevel = parseInt(numberMatch[0], 10);
  } else {
    // Default: increase by 1
    newLevel = (userData.level || 1) + 1;
  }

  userData.level = Math.max(1, newLevel);
  userData.totalXp = getTotalXpForLevel(userData.level) + userData.currentXp;
  await saveUserLevelData(targetId, userData, db);

  // Sync roles
  await syncMemberLevelRoles(mentionedMember, userData.level);

  // Trigger announcement
  await sendLevelUpNotification(message.guild, mentionedMember, userData.level, sendContainer, message.channel);

  await sendContainer(message, {
    description: `✅ **Level Adjusted:** <@${targetId}> has been set to **Level ${userData.level}** (${userData.currentXp}/${getXpNeededForNextLevel(userData.level)} XP).`,
    footer: `AniPedia Level Master Command`
  });
}

/**
 * Calculates global rank position for a user
 */
async function getUserRankPosition(userId, db = null) {
  if (db) {
    try {
      const snap = await db.collection('user_levels')
        .orderBy('totalXp', 'desc')
        .limit(200)
        .get();

      let rank = 1;
      for (const doc of snap.docs) {
        if (doc.id === userId) return rank;
        rank++;
      }
    } catch (err) {}
  }

  // Fallback to in-memory cache
  const sorted = Array.from(userLevelsCache.values()).sort((a, b) => (b.totalXp || 0) - (a.totalXp || 0));
  const idx = sorted.findIndex(u => u.userId === userId);
  return idx !== -1 ? idx + 1 : 1;
}

/**
 * Formats voice seconds to string "Xd Yh" or "Xh Ym"
 */
function formatVoiceTime(seconds = 0) {
  if (!seconds || seconds <= 0) return '0m';
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);

  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

const CARD_FONT = "'DejaVu Sans', 'Liberation Sans', 'Noto Sans', 'Segoe UI', sans-serif";

function rgbToHsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  let h = 0, s = 0;
  const l = (max + min) / 2;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    switch (max) {
      case r: h = (g - b) / d + (g < b ? 6 : 0); break;
      case g: h = (b - r) / d + 2; break;
      case b: h = (r - g) / d + 4; break;
    }
    h /= 6;
  }
  return [h, s, l];
}

function hslToHex(h, s, l) {
  const hue2rgb = (p, q, t) => {
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  let r, g, b;
  if (s === 0) {
    r = g = b = l;
  } else {
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    r = hue2rgb(p, q, h + 1 / 3);
    g = hue2rgb(p, q, h);
    b = hue2rgb(p, q, h - 1 / 3);
  }
  const toHex = x => Math.round(x * 255).toString(16).padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

function extractVibrantColorFromImage(img, fallbackHex = '#f5b041') {
  if (!img) return fallbackHex;
  try {
    const sampleSize = 24;
    const c = createCanvas(sampleSize, sampleSize);
    const sctx = c.getContext('2d');
    sctx.drawImage(img, 0, 0, sampleSize, sampleSize);
    const data = sctx.getImageData(0, 0, sampleSize, sampleSize).data;

    const buckets = new Map();
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i], g = data[i + 1], b = data[i + 2], a = data[i + 3];
      if (a < 128) continue;
      const [h, s, l] = rgbToHsl(r, g, b);
      if (s < 0.25 || l < 0.16 || l > 0.88) continue;

      const key = `${r >> 4}_${g >> 4}_${b >> 4}`;
      const weight = (s * s) * (1 - Math.abs(l - 0.52));
      const prev = buckets.get(key) || { rSum: 0, gSum: 0, bSum: 0, count: 0, score: 0 };
      prev.rSum += r;
      prev.gSum += g;
      prev.bSum += b;
      prev.count += 1;
      prev.score += weight;
      buckets.set(key, prev);
    }

    if (buckets.size === 0) return fallbackHex;

    let best = null;
    for (const bucket of buckets.values()) {
      if (!best || bucket.score > best.score) best = bucket;
    }
    if (!best || best.count === 0) return fallbackHex;

    const avgR = Math.round(best.rSum / best.count);
    const avgG = Math.round(best.gSum / best.count);
    const avgB = Math.round(best.bSum / best.count);
    const [h, s, l] = rgbToHsl(avgR, avgG, avgB);
    const boostedS = Math.max(0.68, Math.min(0.95, s));
    const boostedL = Math.max(0.52, Math.min(0.66, l));
    return hslToHex(h, boostedS, boostedL);
  } catch (err) {
    return fallbackHex;
  }
}

/**
 * Renders high-resolution Canvas Rank Card (Image 5 sleek dark design with vibrant PFP accent)
 */
async function generateRankCard(member, levelData, rankPosition) {
  const level = levelData.level || 1;
  const currentXp = levelData.currentXp || 0;
  const nextXp = getXpNeededForNextLevel(level);
  const progressPercent = Math.min(1.0, Math.max(0, currentXp / nextXp));
  const messagesCount = (levelData.messagesCount || 0).toLocaleString();
  const voiceTime = formatVoiceTime(levelData.voiceSeconds || 0);

  const width = 960;
  const height = 250;
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');

  let avatarImg = null;
  try {
    const avatarUrl = member.user.displayAvatarURL({ extension: 'png', size: 512 });
    avatarImg = await loadImage(avatarUrl);
  } catch (err) {}

  const roleFallback = (member.displayHexColor && member.displayHexColor !== '#000000') ? member.displayHexColor : '#f5b041';
  const accentColor = extractVibrantColorFromImage(avatarImg, roleFallback);

  // Dark rounded card background
  ctx.fillStyle = '#111214';
  ctx.beginPath();
  ctx.roundRect(4, 4, width - 8, height - 8, 18);
  ctx.fill();

  // Crisp vibrant accent border
  ctx.strokeStyle = accentColor;
  ctx.lineWidth = 2.5;
  ctx.stroke();

  // Circular Avatar on the left with vibrant ring
  const avatarCenterX = 118;
  const avatarCenterY = height / 2;
  const avatarRadius = 72;

  ctx.save();
  ctx.beginPath();
  ctx.arc(avatarCenterX, avatarCenterY, avatarRadius, 0, Math.PI * 2);
  ctx.clip();

  if (avatarImg) {
    ctx.drawImage(avatarImg, avatarCenterX - avatarRadius, avatarCenterY - avatarRadius, avatarRadius * 2, avatarRadius * 2);
  } else {
    ctx.fillStyle = '#1e1f22';
    ctx.fill();
  }
  ctx.restore();

  ctx.beginPath();
  ctx.arc(avatarCenterX, avatarCenterY, avatarRadius, 0, Math.PI * 2);
  ctx.strokeStyle = accentColor;
  ctx.lineWidth = 3.5;
  ctx.stroke();

  const contentX = 225;
  const rightX = 910;
  const displayName = (member.displayName || member.user.username || 'User').slice(0, 26);

  // Top row: Display Name (left) + RANK #X (right)
  ctx.textAlign = 'left';
  ctx.fillStyle = '#ffffff';
  ctx.font = `bold 36px ${CARD_FONT}`;
  ctx.fillText(displayName, contentX, 68);

  ctx.textAlign = 'right';
  ctx.fillStyle = accentColor;
  ctx.font = `bold 32px ${CARD_FONT}`;
  ctx.fillText(`RANK #${rankPosition}`, rightX, 68);

  // Middle row: Voice time (left) + Messages (right)
  ctx.textAlign = 'left';
  ctx.fillStyle = '#b5bac1';
  ctx.font = `22px ${CARD_FONT}`;
  ctx.fillText(`Voice time: ${voiceTime}`, contentX, 108);

  ctx.textAlign = 'right';
  ctx.fillText(`Messages: ${messagesCount}`, rightX, 108);

  // XP Progress Bar
  const barX = contentX;
  const barY = 134;
  const barWidth = rightX - contentX;
  const barHeight = 24;
  const barRadius = barHeight / 2;

  ctx.fillStyle = '#2b2d31';
  ctx.beginPath();
  ctx.roundRect(barX, barY, barWidth, barHeight, barRadius);
  ctx.fill();

  const rawFill = barWidth * progressPercent;
  const fillWidth = progressPercent > 0 ? Math.max(barHeight, rawFill) : 0;
  if (fillWidth > 0) {
    ctx.fillStyle = accentColor;
    ctx.beginPath();
    ctx.roundRect(barX, barY, Math.min(barWidth, fillWidth), barHeight, barRadius);
    ctx.fill();
  }

  // Bottom row: Level X (left) + current / next XP (right)
  ctx.textAlign = 'left';
  ctx.fillStyle = accentColor;
  ctx.font = `bold 26px ${CARD_FONT}`;
  ctx.fillText(`Level ${level}`, contentX, 200);

  ctx.textAlign = 'right';
  ctx.fillStyle = '#b5bac1';
  ctx.font = `24px ${CARD_FONT}`;
  ctx.fillText(`${currentXp.toLocaleString()} / ${nextXp.toLocaleString()} XP`, rightX, 200);

  return canvas.toBuffer('image/png');
}

/**
 * Command: <rank [@user]> / /rank
 */
async function handleRankCommand(context, client, db, sendContainer) {
  const isInteraction = Boolean(context.isChatInputCommand || (context.reply && context.commandName));
  const channel = context.channel;
  const guild = context.guild;
  const authorId = isInteraction ? context.user.id : context.author.id;
  const channelId = context.channelId || channel?.id;

  if (LEVELING_TEST_MODE && (authorId !== MASTER_USER_ID || channelId !== TESTING_CHANNEL_ID)) {
    if (isInteraction && context.deferred) {
      await context.editReply({ content: `Leveling system is currently in private testing in <#${TESTING_CHANNEL_ID}> for Master.` });
    } else if (isInteraction) {
      await context.reply({ content: `Leveling system is currently in private testing in <#${TESTING_CHANNEL_ID}> for Master.`, ephemeral: true });
    } else {
      const msg = await context.reply(`Leveling system is currently in private testing in <#${TESTING_CHANNEL_ID}> for Master.`);
      setTimeout(() => msg.delete().catch(() => {}), 5000);
    }
    return;
  }

  let targetMember = null;
  if (isInteraction) {
    targetMember = context.options.getMember('user') || context.member;
  } else {
    targetMember = context.mentions.members.first();
    if (!targetMember) {
      const cleanQuery = context.content.replace(/^<rank\s*/i, '').trim();
      if (cleanQuery) {
        targetMember = guild.members.cache.find(m =>
          m.user.username.toLowerCase() === cleanQuery.toLowerCase() ||
          (m.displayName && m.displayName.toLowerCase() === cleanQuery.toLowerCase()) ||
          m.id === cleanQuery
        );
      }
    }
    if (!targetMember) targetMember = context.member;
  }

  if (!isInteraction && channel && typeof channel.sendTyping === 'function') {
    channel.sendTyping().catch(() => {});
  }

  const levelData = await getUserLevelData(targetMember.id, targetMember.user.username, db);
  const rankPos = await getUserRankPosition(targetMember.id, db);

  const cardBuffer = await generateRankCard(targetMember, levelData, rankPos);
  const attachment = new AttachmentBuilder(cardBuffer, { name: `rank_${targetMember.id}.png` });

  if (isInteraction) {
    if (context.deferred && !context.replied) {
      await context.editReply({ files: [attachment] });
    } else {
      await context.reply({ files: [attachment] });
    }
  } else {
    await context.reply({ files: [attachment] });
  }
}

const LEADERBOARD_PAGE_SIZE = 10;

async function fetchLeaderboardUsers(mode = 'all', db = null) {
  let allUsers = [];
  if (db) {
    try {
      const snap = await db.collection('user_levels').get();
      allUsers = snap.docs.map(d => syncWeeklyBucket({ userId: d.id, ...d.data() }));
    } catch (err) {
      console.error('[Leveling] Error querying leaderboard:', err.message);
    }
  }

  if (allUsers.length === 0) {
    allUsers = Array.from(userLevelsCache.values()).map(u => syncWeeklyBucket({ ...u }));
  }

  if (mode === 'weekly') {
    return allUsers
      .filter(u => (u.weeklyXp || 0) > 0)
      .sort((a, b) => (b.weeklyXp || 0) - (a.weeklyXp || 0));
  }

  return allUsers.sort((a, b) => (b.totalXp || 0) - (a.totalXp || 0));
}

async function generateLeaderboardCard(guild, users, mode = 'all', page = 1) {
  const totalPages = Math.max(1, Math.ceil(users.length / LEADERBOARD_PAGE_SIZE));
  const safePage = Math.min(Math.max(1, page), totalPages);
  const startIdx = (safePage - 1) * LEADERBOARD_PAGE_SIZE;
  const pageUsers = users.slice(startIdx, startIdx + LEADERBOARD_PAGE_SIZE);

  const rowCount = Math.max(1, pageUsers.length);
  const width = 920;
  const headerH = 74;
  const rowH = 74;
  const footerH = 54;
  const height = headerH + rowCount * rowH + footerH;

  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');

  // Dark rounded card background (Image 3 style)
  ctx.fillStyle = '#111214';
  ctx.beginPath();
  ctx.roundRect(0, 0, width, height, 16);
  ctx.fill();
  ctx.strokeStyle = '#26272b';
  ctx.lineWidth = 2;
  ctx.stroke();

  // Header
  ctx.textAlign = 'left';
  ctx.fillStyle = '#f3f4f6';
  ctx.font = 'bold 26px DejaVu Sans, Liberation Sans, Noto Sans, sans-serif';
  ctx.fillText('Anipedia XP leaderboard', 34, 46);

  // Mode badge on top right
  const badgeText = mode === 'weekly' ? 'WEEKLY' : 'ALL-TIME';
  const badgeColor = mode === 'weekly' ? '#f5b041' : '#3b82f6';
  ctx.font = 'bold 14px DejaVu Sans, Liberation Sans, Noto Sans, sans-serif';
  const badgeW = 98;
  const badgeH = 28;
  const badgeX = width - 34 - badgeW;
  const badgeY = 23;
  ctx.fillStyle = 'rgba(255, 255, 255, 0.06)';
  ctx.beginPath();
  ctx.roundRect(badgeX, badgeY, badgeW, badgeH, 8);
  ctx.fill();
  ctx.strokeStyle = badgeColor;
  ctx.lineWidth = 1.5;
  ctx.stroke();
  ctx.textAlign = 'center';
  ctx.fillStyle = badgeColor;
  ctx.fillText(badgeText, badgeX + badgeW / 2, badgeY + 19);

  if (pageUsers.length === 0) {
    ctx.textAlign = 'center';
    ctx.fillStyle = '#9ca3af';
    ctx.font = '20px DejaVu Sans, Liberation Sans, Noto Sans, sans-serif';
    ctx.fillText(
      mode === 'weekly'
        ? 'No weekly XP recorded yet! Start chatting or talking in VC.'
        : 'No XP data recorded yet! Start chatting to earn XP.',
      width / 2,
      headerH + rowH / 2
    );
  } else {
    const maxWeekly = Math.max(1, ...(users.map(u => u.weeklyXp || 0)));
    const avatarPalette = ['#e0e7ff', '#dcfce7', '#ffedd5', '#fce7f3', '#e0f2fe'];

    for (let i = 0; i < pageUsers.length; i++) {
      const u = pageUsers[i];
      const rankNum = startIdx + i + 1;
      const rowY = headerH + i * rowH;

      // Rank #
      ctx.textAlign = 'left';
      ctx.font = 'bold 20px DejaVu Sans, Liberation Sans, Noto Sans, sans-serif';
      if (rankNum === 1) ctx.fillStyle = '#f59e0b';
      else if (rankNum === 2) ctx.fillStyle = '#cbd5e1';
      else if (rankNum === 3) ctx.fillStyle = '#d97706';
      else ctx.fillStyle = '#94a3b8';
      ctx.fillText(`#${rankNum}`, 34, rowY + 34);

      // Avatar tile (40x40 rounded)
      const avX = 86;
      const avY = rowY + 11;
      const avSize = 40;
      let avatarDrawn = false;

      if (guild) {
        const cachedMember = guild.members.cache.get(u.userId);
        if (cachedMember) {
          try {
            const avUrl = cachedMember.user.displayAvatarURL({ extension: 'png', size: 128 });
            const avImg = await loadImage(avUrl);
            ctx.save();
            ctx.beginPath();
            ctx.roundRect(avX, avY, avSize, avSize, 10);
            ctx.clip();
            ctx.drawImage(avImg, avX, avY, avSize, avSize);
            ctx.restore();
            avatarDrawn = true;
          } catch (e) {}
        }
      }

      if (!avatarDrawn) {
        ctx.fillStyle = avatarPalette[i % avatarPalette.length];
        ctx.beginPath();
        ctx.roundRect(avX, avY, avSize, avSize, 10);
        ctx.fill();
        ctx.textAlign = 'center';
        ctx.fillStyle = '#1f2937';
        ctx.font = 'bold 18px DejaVu Sans, Liberation Sans, Noto Sans, sans-serif';
        const initial = (u.username || 'U').charAt(0).toUpperCase();
        ctx.fillText(initial, avX + avSize / 2, avY + 26);
      }

      const barX = 142;
      const rightEdge = width - 34;
      const barW = rightEdge - barX;

      // Username + Level
      const displayHandle = `@${(u.username || 'User').slice(0, 24)}`;
      ctx.textAlign = 'left';
      ctx.fillStyle = '#f3f4f6';
      ctx.font = 'bold 19px DejaVu Sans, Liberation Sans, Noto Sans, sans-serif';
      ctx.fillText(displayHandle, barX, rowY + 24);

      ctx.textAlign = 'right';
      ctx.fillStyle = '#9ca3af';
      ctx.font = '17px DejaVu Sans, Liberation Sans, Noto Sans, sans-serif';
      ctx.fillText(`Level ${u.level || 1}`, rightEdge, rowY + 24);

      // Blue progress bar
      const nextXp = getXpNeededForNextLevel(u.level || 1);
      const ratio = mode === 'weekly'
        ? Math.min(1, Math.max(0, (u.weeklyXp || 0) / maxWeekly))
        : Math.min(1, Math.max(0, (u.currentXp || 0) / nextXp));

      const barY = rowY + 34;
      const barH = 9;
      ctx.fillStyle = '#26272d';
      ctx.beginPath();
      ctx.roundRect(barX, barY, barW, barH, 4.5);
      ctx.fill();

      if (ratio > 0) {
        ctx.fillStyle = '#2563eb';
        ctx.beginPath();
        ctx.roundRect(barX, barY, Math.max(barH, barW * ratio), barH, 4.5);
        ctx.fill();
      }

      // XP subtitle
      ctx.textAlign = 'left';
      ctx.fillStyle = '#9ca3af';
      ctx.font = '14px DejaVu Sans, Liberation Sans, Noto Sans, sans-serif';
      const subText = mode === 'weekly'
        ? `+${(u.weeklyXp || 0).toLocaleString()} XP this week • ${(u.totalXp || 0).toLocaleString()} Total XP`
        : `${(u.currentXp || 0).toLocaleString()} / ${nextXp.toLocaleString()} XP`;
      ctx.fillText(subText, barX, rowY + 60);

      // Divider
      if (i < pageUsers.length - 1) {
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.06)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(34, rowY + rowH - 2);
        ctx.lineTo(rightEdge, rowY + rowH - 2);
        ctx.stroke();
      }
    }
  }

  // Footer
  ctx.textAlign = 'left';
  ctx.fillStyle = '#9ca3af';
  ctx.font = '16px DejaVu Sans, Liberation Sans, Noto Sans, sans-serif';
  ctx.fillText(`Page ${safePage} of ${totalPages}`, 34, height - 20);

  ctx.textAlign = 'right';
  ctx.fillStyle = '#6b7280';
  ctx.fillText(`${users.length} Ranked Members`, width - 34, height - 20);

  return { buffer: canvas.toBuffer('image/png'), page: safePage, totalPages };
}

async function buildLeaderboardPayload(guild, mode = 'all', page = 1, authorId = '', db = null) {
  const users = await fetchLeaderboardUsers(mode, db);
  const { buffer, page: safePage, totalPages } = await generateLeaderboardCard(guild, users, mode, page);
  const attachment = new AttachmentBuilder(buffer, { name: `leaderboard_${mode}_p${safePage}.png` });

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`xplb_prev_${mode}_${safePage}_${authorId}`)
      .setLabel('Previous')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(safePage <= 1),
    new ButtonBuilder()
      .setCustomId(`xplb_next_${mode}_${safePage}_${authorId}`)
      .setLabel('Next')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(safePage >= totalPages),
    new ButtonBuilder()
      .setCustomId(`xplb_mode_all_${authorId}`)
      .setLabel('All-Time')
      .setStyle(mode === 'all' ? ButtonStyle.Primary : ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`xplb_mode_weekly_${authorId}`)
      .setLabel('Weekly')
      .setStyle(mode === 'weekly' ? ButtonStyle.Primary : ButtonStyle.Secondary)
  );

  return { files: [attachment], components: [row] };
}

/**
 * Command: <leaderboard> / <xpleaderboard> / <xpleaderboard weekly> / /leaderboard
 */
async function handleXpLeaderboardCommand(context, client, db, sendContainer) {
  const isInteraction = Boolean(context.isChatInputCommand || (context.reply && context.commandName));
  const guild = context.guild;
  const authorId = isInteraction ? context.user.id : context.author.id;
  const channelId = context.channelId || context.channel?.id;

  if (LEVELING_TEST_MODE && (authorId !== MASTER_USER_ID || channelId !== TESTING_CHANNEL_ID)) {
    if (isInteraction && context.deferred) {
      await context.editReply({ content: `XP Leaderboard is currently in private testing in <#${TESTING_CHANNEL_ID}> for Master.` });
    } else if (isInteraction) {
      await context.reply({ content: `XP Leaderboard is currently in private testing in <#${TESTING_CHANNEL_ID}> for Master.`, ephemeral: true });
    } else {
      const msg = await context.reply(`XP Leaderboard is currently in private testing in <#${TESTING_CHANNEL_ID}> for Master.`);
      setTimeout(() => msg.delete().catch(() => {}), 5000);
    }
    return;
  }

  let mode = 'all';
  if (!isInteraction && typeof context.content === 'string') {
    if (/\bweekly\b|\bweek\b/i.test(context.content)) mode = 'weekly';
  }

  if (!isInteraction && context.channel && typeof context.channel.sendTyping === 'function') {
    context.channel.sendTyping().catch(() => {});
  }

  const payload = await buildLeaderboardPayload(guild, mode, 1, authorId, db);

  if (isInteraction) {
    if (context.deferred && !context.replied) {
      await context.editReply(payload);
    } else {
      await context.reply(payload);
    }
  } else {
    await context.reply(payload);
  }
}

/**
 * Handles Previous / Next / All-Time / Weekly buttons on XP Leaderboard
 */
async function handleLeaderboardButton(interaction, db) {
  const customId = interaction.customId || '';
  if (!customId.startsWith('xplb_')) return false;

  const parts = customId.split('_');
  const action = parts[1]; // 'prev' | 'next' | 'mode'
  let mode = 'all';
  let page = 1;
  let ownerId = '';

  if (action === 'mode') {
    mode = parts[2] === 'weekly' ? 'weekly' : 'all';
    page = 1;
    ownerId = parts[3] || '';
  } else {
    mode = parts[2] === 'weekly' ? 'weekly' : 'all';
    const currentPage = parseInt(parts[3], 10) || 1;
    page = action === 'prev' ? Math.max(1, currentPage - 1) : currentPage + 1;
    ownerId = parts[4] || '';
  }

  if (ownerId && interaction.user.id !== ownerId && interaction.user.id !== MASTER_USER_ID) {
    await interaction.reply({ content: 'Only the person who opened this leaderboard can use these buttons!', ephemeral: true });
    return true;
  }

  await interaction.deferUpdate();
  const payload = await buildLeaderboardPayload(interaction.guild, mode, page, ownerId, db);
  await interaction.editReply(payload);
  return true;
}

/**
 * Bulk import helper to seed or restore levels from an array of member objects
 * [ { userId: '...', level: 71, currentXp: 13620, totalXp: ..., messagesCount: ... } ]
 */
async function importXpList(dataList, db = null) {
  if (!Array.isArray(dataList)) return { imported: 0, error: 'Invalid array format' };
  let count = 0;
  for (const entry of dataList) {
    if (!entry.userId) continue;
    const currentData = await getUserLevelData(entry.userId, entry.username || 'User', db);
    const updated = {
      ...currentData,
      ...entry,
      level: entry.level || currentData.level || 1,
      currentXp: entry.currentXp !== undefined ? entry.currentXp : currentData.currentXp,
      totalXp: entry.totalXp !== undefined ? entry.totalXp : getTotalXpForLevel(entry.level || 1) + (entry.currentXp || 0)
    };
    await saveUserLevelData(entry.userId, updated, db);
    count++;
  }
  return { imported: count };
}

module.exports = {
  initLevelingFeature,
  handleMessageXp,
  handleLevelCommand,
  handleRankCommand,
  handleXpLeaderboardCommand,
  handleLeaderboardButton,
  getUserLevelData,
  saveUserLevelData,
  importXpList,
  LEVELING_TEST_MODE,
  TESTING_CHANNEL_ID,
  MASTER_USER_ID
};
