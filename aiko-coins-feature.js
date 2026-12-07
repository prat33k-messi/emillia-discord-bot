const { EmbedBuilder } = require('discord.js');

const MASTER_USER_ID = '1013822181379162142';
const TESTING_CHANNEL_ID = '1555229239727493150';

// Aiko Category & Core Channels
const AIKO_CATEGORY_ID = '1579388928253894706';
const AIKO_SHOP_CHANNEL_ID = '1579390033704788061';
const HALL_OF_DESIGN_CHANNEL_ID = '1579390176197742612';
const NITRO_VC_HUB_ID = '1579390305147555851';

// Linked & Excluded Categories (Defaults)
const DEFAULT_LINKED_CATEGORIES = [
  '1517882822126338048', // GUILD Category
  '1517882822126338049', // Voice Channels Category
  '1579388928253894706'  // Aiko Category
];
const DEFAULT_EXCLUDED_CATEGORIES = [
  '1518193783399776407'  // Bot Commands Category
];

const NO_COIN_CHANNELS = new Set([
  'staff-chat',
  'rank-check',
  'bot-setup',
  'aiko-shop',
  'hall-of-design'
]);

// Test Mode Flag: true = only Master in TESTING_CHANNEL_ID (and Master in VC) earns/tests
let COINS_TEST_MODE = true;

// Earning Rates
const CHAT_COIN_MIN = 5;
const CHAT_COIN_MAX = 10;
const CHAT_COIN_COOLDOWN_MS = 60 * 1000; // 1 minute cooldown
const VC_COIN_UNMUTED_PER_TICK = 4;      // 4 coins every 30s = 8 coins/min (mic open only)
const DAILY_BASE_COINS = 150;
const DAILY_STREAK_BONUS = 25;
const DAILY_COOLDOWN_MS = 24 * 60 * 60 * 1000;

const linkedCategories = new Set(DEFAULT_LINKED_CATEGORIES);
const excludedCategories = new Set(DEFAULT_EXCLUDED_CATEGORIES);
const treasuryCache = new Map();
const chatCoinCooldowns = new Map();
let vcCoinInterval = null;

function getParentCategoryId(channel) {
  if (!channel) return null;
  if (channel.parent?.parentId) return channel.parent.parentId;
  return channel.parentId || null;
}

function isChannelLinkedForCoins(channel) {
  if (!channel) return false;
  if (COINS_TEST_MODE && channel.id === TESTING_CHANNEL_ID) return true;
  const name = (channel.name || '').toLowerCase();
  if (NO_COIN_CHANNELS.has(name)) return false;

  const catId = getParentCategoryId(channel);
  if (!catId) return false;
  if (excludedCategories.has(catId)) return false;
  return linkedCategories.has(catId);
}

async function saveCategoryLinks(db) {
  if (!db) return;
  try {
    await db.collection('aiko_config').doc('category_links').set({
      linkedCategories: Array.from(linkedCategories),
      excludedCategories: Array.from(excludedCategories),
      aikoCategoryId: AIKO_CATEGORY_ID,
      shopChannelId: AIKO_SHOP_CHANNEL_ID,
      hallOfDesignChannelId: HALL_OF_DESIGN_CHANNEL_ID,
      nitroVcHubId: NITRO_VC_HUB_ID,
      updatedAt: new Date()
    }, { merge: true });
  } catch (err) {
    console.error('[AikoCoins] Error saving category links:', err.message);
  }
}

async function getTreasury(userId, username = 'User', db = null) {
  if (treasuryCache.has(userId)) {
    const cached = treasuryCache.get(userId);
    if (username && username !== 'User') cached.username = username;
    return cached;
  }

  let data = {
    userId,
    username,
    balance: 0,
    totalEarned: 0,
    totalSpent: 0,
    chatEarned: 0,
    vcEarned: 0,
    lastChatCoinAt: 0,
    dailyClaimedAt: 0,
    dailyStreak: 0
  };

  if (db) {
    try {
      const doc = await db.collection('aiko_treasury').doc(userId).get();
      if (doc.exists) {
        data = { ...data, ...doc.data() };
      }
    } catch (err) {
      console.error(`[AikoCoins] Error loading treasury for ${userId}:`, err.message);
    }
  }

  treasuryCache.set(userId, data);
  return data;
}

async function saveTreasury(userId, data, db = null) {
  treasuryCache.set(userId, data);
  if (db) {
    try {
      await db.collection('aiko_treasury').doc(userId).set({
        ...data,
        updatedAt: new Date()
      }, { merge: true });
    } catch (err) {
      console.error(`[AikoCoins] Error saving treasury for ${userId}:`, err.message);
    }
  }
}

async function addCoins(userId, username, amount, source = 'other', db = null) {
  if (!amount || amount <= 0) return null;
  const data = await getTreasury(userId, username, db);
  data.balance = (data.balance || 0) + amount;
  data.totalEarned = (data.totalEarned || 0) + amount;
  if (source === 'chat') data.chatEarned = (data.chatEarned || 0) + amount;
  if (source === 'vc') data.vcEarned = (data.vcEarned || 0) + amount;
  await saveTreasury(userId, data, db);
  return data;
}

async function initAikoCoinsFeature(client, db) {
  if (db) {
    try {
      const doc = await db.collection('aiko_config').doc('category_links').get();
      if (doc.exists) {
        const cfg = doc.data();
        if (Array.isArray(cfg.linkedCategories)) {
          linkedCategories.clear();
          cfg.linkedCategories.forEach(id => linkedCategories.add(id));
        }
        if (Array.isArray(cfg.excludedCategories)) {
          excludedCategories.clear();
          cfg.excludedCategories.forEach(id => excludedCategories.add(id));
        }
      } else {
        await saveCategoryLinks(db);
      }
    } catch (err) {
      console.error('[AikoCoins] Error loading category links:', err.message);
    }
  }

  if (vcCoinInterval) clearInterval(vcCoinInterval);
  vcCoinInterval = setInterval(async () => {
    try {
      for (const guild of client.guilds.cache.values()) {
        for (const channel of guild.channels.cache.values()) {
          if (!channel.isVoiceBased()) continue;
          if (guild.afkChannelId && channel.id === guild.afkChannelId) continue;
          if (!isChannelLinkedForCoins(channel)) continue;

          const humanMembers = Array.from(channel.members.values()).filter(m => !m.user.bot);
          if (!COINS_TEST_MODE && humanMembers.length < 2) continue;

          for (const member of humanMembers) {
            if (COINS_TEST_MODE && member.id !== MASTER_USER_ID) continue;

            const v = member.voice;
            // Only award VC coins when mic is open (unmuted & not deafened)
            if (!v || v.deaf || v.selfDeaf || v.mute || v.selfMute || v.suppress) continue;

            await addCoins(member.id, member.user.username, VC_COIN_UNMUTED_PER_TICK, 'vc', db);
          }
        }
      }
    } catch (err) {
      console.error('[AikoCoins] VC coin tick error:', err.message);
    }
  }, 30 * 1000);

  console.log('[AikoCoins] Category linking & Treasury engine initialized.');
}

async function handleMessageCoins(message, db) {
  if (!message || !message.guild || message.author.bot) return;
  const authorId = message.author.id;
  const channel = message.channel;

  if (COINS_TEST_MODE) {
    if (channel.id !== TESTING_CHANNEL_ID || authorId !== MASTER_USER_ID) return;
  }

  if (!isChannelLinkedForCoins(channel)) return;

  const content = (message.content || '').trim();
  if (content.startsWith('<') || content.startsWith('-') || content.startsWith('/')) return;
  if (content.length < 2) return;

  const now = Date.now();
  const data = await getTreasury(authorId, message.author.username, db);
  const lastAt = chatCoinCooldowns.get(authorId) || data.lastChatCoinAt || 0;
  if (now - lastAt < CHAT_COIN_COOLDOWN_MS) return;

  const earned = Math.floor(Math.random() * (CHAT_COIN_MAX - CHAT_COIN_MIN + 1)) + CHAT_COIN_MIN;
  chatCoinCooldowns.set(authorId, now);
  data.lastChatCoinAt = now;
  data.balance = (data.balance || 0) + earned;
  data.totalEarned = (data.totalEarned || 0) + earned;
  data.chatEarned = (data.chatEarned || 0) + earned;
  await saveTreasury(authorId, data, db);
}

async function handleAikoCoinsCommand(message, client, db, sendContainer) {
  const content = (message.content || '').trim();
  const clean = content.replace(/^[<-]/, '').trim();
  const args = clean.split(/\s+/);
  const cmd = (args[0] || '').toLowerCase();
  const authorId = message.author.id;
  const channelId = message.channel.id;

  const coinCmds = new Set([
    'linkcategory', 'unlinkcategory', 'linkedcategories',
    'bal', 'balance', 'coins', 'treasury', 'daily', 'givecoins', 'addcoins'
  ]);
  if (!coinCmds.has(cmd)) return false;

  // Admin Category Linking Commands (Master only)
  if (cmd === 'linkcategory' || cmd === 'unlinkcategory' || cmd === 'linkedcategories') {
    if (authorId !== MASTER_USER_ID) {
      await sendContainer(message, `<@${authorId}> • Only Master <@${MASTER_USER_ID}> can manage Category Links.`);
      return true;
    }

    if (cmd === 'linkedcategories') {
      const formatCat = id => {
        const ch = message.guild.channels.cache.get(id);
        return ch ? `• **${ch.name}** (\`${id}\`)` : `• \`${id}\``;
      };
      const linkedList = Array.from(linkedCategories).map(formatCat).join('\n') || 'None';
      const excludedList = Array.from(excludedCategories).map(formatCat).join('\n') || 'None';

      await sendContainer(message, {
        title: '🔗 Aiko Category Linking',
        description:
          `**Linked Categories (Earn Coins & XP):**\n${linkedList}\n\n` +
          `**Excluded Categories:**\n${excludedList}\n\n` +
          `**Aiko System Channels:**\n` +
          `• Shop: <#${AIKO_SHOP_CHANNEL_ID}>\n` +
          `• Hall of Design: <#${HALL_OF_DESIGN_CHANNEL_ID}>\n` +
          `• Nitro VC Hub: <#${NITRO_VC_HUB_ID}>`,
        footer: `Mode: ${COINS_TEST_MODE ? 'Testing (Master + Test Channel)' : 'Live Server-Wide'}`
      });
      return true;
    }

    const targetId = args[1];
    if (!targetId || !/^\d{15,22}$/.test(targetId)) {
      await sendContainer(message, `<@${authorId}> • Usage: \`<${cmd} <categoryId>\``);
      return true;
    }

    if (cmd === 'linkcategory') {
      linkedCategories.add(targetId);
      excludedCategories.delete(targetId);
      await saveCategoryLinks(db);
      await sendContainer(message, `<@${authorId}> • ✅ Linked category \`${targetId}\` for Aiko Coins & XP!`);
    } else {
      linkedCategories.delete(targetId);
      excludedCategories.add(targetId);
      await saveCategoryLinks(db);
      await sendContainer(message, `<@${authorId}> • 🚫 Unlinked & excluded category \`${targetId}\` from Aiko Coins.`);
    }
    return true;
  }

  // Test mode gate for user coin commands
  if (COINS_TEST_MODE && (authorId !== MASTER_USER_ID || channelId !== TESTING_CHANNEL_ID)) {
    const msg = await message.reply(`Aiko Coins is currently in private testing in <#${TESTING_CHANNEL_ID}> for Master.`);
    setTimeout(() => msg.delete().catch(() => {}), 5000);
    return true;
  }

  if (cmd === 'bal' || cmd === 'balance' || cmd === 'coins' || cmd === 'treasury') {
    const targetMember = message.mentions.members.first() || message.member;
    const data = await getTreasury(targetMember.id, targetMember.user.username, db);

    await sendContainer(message, {
      title: `🪙 ${targetMember.displayName}'s Aiko Treasury`,
      description:
        `**Wallet Balance:** \`${(data.balance || 0).toLocaleString()}\` **Aiko Coins**\n\n` +
        `• **Total Earned:** \`${(data.totalEarned || 0).toLocaleString()}\`\n` +
        `• **From Chatting:** \`${(data.chatEarned || 0).toLocaleString()}\`\n` +
        `• **From Voice (Mic Open):** \`${(data.vcEarned || 0).toLocaleString()}\`\n` +
        `• **Daily Streak:** \`${data.dailyStreak || 0} day(s)\``,
      footer: 'AniPedia Aiko Economy'
    });
    return true;
  }

  if (cmd === 'daily') {
    const data = await getTreasury(authorId, message.author.username, db);
    const now = Date.now();
    const elapsed = now - (data.dailyClaimedAt || 0);

    if (elapsed < DAILY_COOLDOWN_MS) {
      const remainingMs = DAILY_COOLDOWN_MS - elapsed;
      const hrs = Math.floor(remainingMs / 3600000);
      const mins = Math.floor((remainingMs % 3600000) / 60000);
      await sendContainer(message, `<@${authorId}> • ⏳ You already claimed your daily Aiko Coins! Come back in **${hrs}h ${mins}m**.`);
      return true;
    }

    const withinStreak = elapsed < DAILY_COOLDOWN_MS * 2;
    const nextStreak = withinStreak ? Math.min(7, (data.dailyStreak || 0) + 1) : 1;
    const reward = DAILY_BASE_COINS + (nextStreak - 1) * DAILY_STREAK_BONUS;

    data.dailyClaimedAt = now;
    data.dailyStreak = nextStreak;
    data.balance = (data.balance || 0) + reward;
    data.totalEarned = (data.totalEarned || 0) + reward;
    await saveTreasury(authorId, data, db);

    await sendContainer(message, {
      title: '🎁 Daily Aiko Coins Claimed!',
      description:
        `<@${authorId}> received **+${reward.toLocaleString()} Aiko Coins**!\n` +
        `• **Streak:** \`${nextStreak} day(s)\`\n` +
        `• **New Balance:** \`${data.balance.toLocaleString()}\` Aiko Coins`,
      footer: 'AniPedia Aiko Economy'
    });
    return true;
  }

  if (cmd === 'givecoins' || cmd === 'addcoins') {
    if (authorId !== MASTER_USER_ID) {
      await sendContainer(message, `<@${authorId}> • Only Master <@${MASTER_USER_ID}> can grant Aiko Coins.`);
      return true;
    }
    const targetMember = message.mentions.members.first() || message.member;
    const amount = parseInt(args.find(a => /^\d+$/.test(a)) || '0', 10);
    if (!amount || amount <= 0) {
      await sendContainer(message, `<@${authorId}> • Usage: \`<${cmd} @user <amount>\``);
      return true;
    }

    const updated = await addCoins(targetMember.id, targetMember.user.username, amount, 'admin', db);
    await sendContainer(message, `<@${authorId}> • ✅ Added **${amount.toLocaleString()} Aiko Coins** to <@${targetMember.id}> (Balance: \`${updated.balance.toLocaleString()}\`).`);
    return true;
  }

  return false;
}

module.exports = {
  initAikoCoinsFeature,
  handleMessageCoins,
  handleAikoCoinsCommand,
  getTreasury,
  saveTreasury,
  addCoins,
  isChannelLinkedForCoins,
  AIKO_CATEGORY_ID,
  AIKO_SHOP_CHANNEL_ID,
  HALL_OF_DESIGN_CHANNEL_ID,
  NITRO_VC_HUB_ID,
  COINS_TEST_MODE
};
