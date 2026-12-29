const { EmbedBuilder } = require('discord.js');

const MASTER_USER_ID = '1013822181379162142';
const TESTING_CHANNEL_ID = '1555229239727493150';
const RESTRICTED_GENERAL_CHANNEL_ID = '1517882822126338050';

// Bank Identity & Currency
const BANK_NAME = 'Aiko Reserve Bank';
const BANK_CODE = 'ARB';
const CURRENCY_NAME = 'Aiko Coins';
const CURRENCY_SYMBOL = 'AC';

// Aiko Category & Core Channels
const AIKO_CATEGORY_ID = '1579388928253894706';
const AIKO_CHAT_CHANNEL_ID = '1568586444979703818';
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

// Balanced Rates (1,000+ AC Economy Scale)
const CHAT_COIN_AMOUNT = 10;              // 10 AC per eligible message (fair, no hard chat cap)
const CHAT_COIN_COOLDOWN_MS = 45 * 1000;  // 45s anti-spam cooldown

const VC_COIN_PER_5_MIN = 25;             // 25 AC per 5 minutes (mic open, not deafened)
const DAILY_VC_CAP = 1000;                // Max 1,000 AC/day from VC

const DAILY_BASE_COINS = 250;             // 250 AC daily claim
const DAILY_STREAK_BONUS = 50;            // +50 AC per streak day (max 7 days = 550 AC)
const DAILY_COOLDOWN_MS = 24 * 60 * 60 * 1000;

const linkedCategories = new Set(DEFAULT_LINKED_CATEGORIES);
const excludedCategories = new Set(DEFAULT_EXCLUDED_CATEGORIES);
const treasuryCache = new Map();
const chatCoinCooldowns = new Map();
const userLocks = new Map();
let vcCoinInterval = null;

// Central Bank State
const centralBank = {
  totalMinted: 0,
  totalBurned: 0,
  totalTaxCollected: 0,
  transferTaxPercent: 5
};

function getTodayKey() {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Per-user async mutex to prevent double-spend / race conditions
 */
async function withUserLock(userId, fn) {
  const prev = userLocks.get(userId) || Promise.resolve();
  let release;
  const next = new Promise(res => { release = res; });
  userLocks.set(userId, next);
  try {
    await prev;
    return await fn();
  } finally {
    release();
    if (userLocks.get(userId) === next) {
      userLocks.delete(userId);
    }
  }
}

// Always locks in the same order, so two people paying each other can't block one another
async function withUserLocks(userIdA, userIdB, fn) {
  if (userIdA === userIdB) return withUserLock(userIdA, fn);
  const [first, second] = [userIdA, userIdB].sort();
  return withUserLock(first, () => withUserLock(second, fn));
}

function parsePositiveInt(raw) {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = parseInt(trimmed, 10);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

const SUPERVISOR_ROLE_ID = '1542798540676276224';

function isSupervisorOrMaster(member) {
  if (!member) return false;
  if (member.id === MASTER_USER_ID) return true;
  if (member.roles?.cache?.has(SUPERVISOR_ROLE_ID)) return true;
  if (member.roles?.cache?.some(r => r.name.toLowerCase().trim() === 'supervisor')) return true;
  return false;
}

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

function normalizeTreasury(data) {
  // Migrate legacy `balance` field cleanly into `wallet`
  if (typeof data.wallet !== 'number') {
    data.wallet = typeof data.balance === 'number' ? data.balance : 0;
  }
  if (typeof data.bank !== 'number') data.bank = 0;
  if (typeof data.frozen !== 'boolean') data.frozen = false;
  if (typeof data.vcActiveSeconds !== 'number') data.vcActiveSeconds = 0;
  if (!Array.isArray(data.transactions)) data.transactions = [];
  if (!Array.isArray(data.ownedThemes)) data.ownedThemes = [];
  if (typeof data.equippedTheme !== 'string') data.equippedTheme = 'default';
  if (!Array.isArray(data.achievements)) data.achievements = [];

  const today = getTodayKey();
  if (data.dailyResetKey !== today) {
    data.dailyResetKey = today;
    data.dailyChatEarned = 0;
    data.dailyVcEarned = 0;
    data.dailyEligibleMsgs = 0;
    data.dailyVcMinutes = 0;
    data.claimedQuests = [];
  }
  if (!Array.isArray(data.claimedQuests)) data.claimedQuests = [];
  return data;
}

function recordTx(data, type, amount, note) {
  if (!Array.isArray(data.transactions)) data.transactions = [];
  data.transactions.unshift({
    type,
    amount,
    note,
    at: Date.now()
  });
  if (data.transactions.length > 25) {
    data.transactions = data.transactions.slice(0, 25);
  }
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
    console.error('[AikoBank] Error saving category links:', err.message);
  }
}

async function saveCentralBank(db) {
  if (!db) return;
  try {
    await db.collection('aiko_config').doc('central_bank').set({
      ...centralBank,
      updatedAt: new Date()
    }, { merge: true });
  } catch (err) {
    console.error('[AikoBank] Error saving central bank:', err.message);
  }
}

async function getTreasury(userId, username = 'User', db = null) {
  if (treasuryCache.has(userId)) {
    const cached = normalizeTreasury(treasuryCache.get(userId));
    if (username && username !== 'User') cached.username = username;
    return cached;
  }

  let data = {
    userId,
    username,
    wallet: 0,
    bank: 0,
    frozen: false,
    totalEarned: 0,
    totalSpent: 0,
    chatEarned: 0,
    vcEarned: 0,
    vcActiveSeconds: 0,
    dailyResetKey: getTodayKey(),
    dailyChatEarned: 0,
    dailyVcEarned: 0,
    lastChatCoinAt: 0,
    dailyClaimedAt: 0,
    dailyStreak: 0,
    transactions: []
  };

  if (db) {
    try {
      const doc = await db.collection('aiko_treasury').doc(userId).get();
      if (doc.exists) {
        data = { ...data, ...doc.data() };
      }
    } catch (err) {
      console.error(`[AikoBank] Error loading account for ${userId}:`, err.message);
      // don't cache an empty account here, the next save would overwrite the real balance
      throw new Error('Could not load the bank account, please try again.');
    }
  }

  normalizeTreasury(data);
  treasuryCache.set(userId, data);
  return data;
}

async function saveTreasury(userId, data, db = null) {
  normalizeTreasury(data);
  data.balance = data.wallet + data.bank; // Keep legacy summary field synced
  treasuryCache.set(userId, data);
  if (db) {
    try {
      await db.collection('aiko_treasury').doc(userId).set({
        ...data,
        updatedAt: new Date()
      }, { merge: true });
    } catch (err) {
      console.error(`[AikoBank] Error saving account for ${userId}:`, err.message);
    }
  }
}

async function mintCoinsToWallet(userId, username, amount, source = 'reward', note = 'Earned', db = null) {
  if (!amount || amount <= 0) return null;
  return withUserLock(userId, async () => {
    const data = await getTreasury(userId, username, db);
    // Refunds and winnings are the member's own money, so those still go through
    if (data.frozen && source !== 'refund' && source !== 'gamble') return data;

    data.wallet += amount;
    data.totalEarned = (data.totalEarned || 0) + amount;
    if (source === 'chat') {
      data.chatEarned = (data.chatEarned || 0) + amount;
      data.dailyChatEarned = (data.dailyChatEarned || 0) + amount;
    } else if (source === 'vc') {
      data.vcEarned = (data.vcEarned || 0) + amount;
      data.dailyVcEarned = (data.dailyVcEarned || 0) + amount;
    }
    recordTx(data, 'MINT', amount, note);
    centralBank.totalMinted += amount;

    await Promise.all([saveTreasury(userId, data, db), saveCentralBank(db)]);
    return data;
  });
}

async function spendFromWallet(userId, username, amount, note = 'Purchase', db = null) {
  const validAmt = parsePositiveInt(amount);
  if (!validAmt) return { ok: false, error: 'Invalid amount.' };

  return withUserLock(userId, async () => {
    const data = await getTreasury(userId, username, db);
    if (data.frozen) return { ok: false, error: 'Your bank account is currently frozen by a Supervisor.' };
    if (data.wallet < validAmt) {
      return { ok: false, error: `Insufficient wallet funds! You have \`${data.wallet.toLocaleString()} ${CURRENCY_SYMBOL}\` in your wallet.` };
    }

    data.wallet -= validAmt;
    data.totalSpent = (data.totalSpent || 0) + validAmt;
    recordTx(data, 'SPEND', -validAmt, note);
    centralBank.totalBurned += validAmt;

    await Promise.all([saveTreasury(userId, data, db), saveCentralBank(db)]);
    return { ok: true, data };
  });
}

async function logBankAction(guild, title, description, color = 0x3b82f6) {
  if (!guild) return;
  const logCh = guild.channels.cache.find(c => c.name === 'aiko-log' || c.name === 'emillia-log');
  if (!logCh) return;
  const embed = new EmbedBuilder()
    .setColor(color)
    .setTitle(`${BANK_NAME} • ${title}`)
    .setDescription(description)
    .setFooter({ text: `${BANK_NAME} (${BANK_CODE})` })
    .setTimestamp();
  await logCh.send({ embeds: [embed] }).catch(() => {});
}

async function initAikoCoinsFeature(client, db) {
  if (db) {
    try {
      const linksDoc = await db.collection('aiko_config').doc('category_links').get();
      if (linksDoc.exists) {
        const cfg = linksDoc.data();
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

      const bankDoc = await db.collection('aiko_config').doc('central_bank').get();
      if (bankDoc.exists) {
        const b = bankDoc.data();
        centralBank.totalMinted = b.totalMinted || 0;
        centralBank.totalBurned = b.totalBurned || 0;
        centralBank.totalTaxCollected = b.totalTaxCollected || 0;
        if (typeof b.transferTaxPercent === 'number') {
          centralBank.transferTaxPercent = b.transferTaxPercent;
        }
      } else {
        await saveCentralBank(db);
      }
    } catch (err) {
      console.error('[AikoBank] Error loading config:', err.message);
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
            if (!v || v.deaf || v.selfDeaf || v.mute || v.selfMute || v.suppress) continue;

            await withUserLock(member.id, async () => {
              const data = await getTreasury(member.id, member.user.username, db);
              if (data.frozen) return;
              if ((data.dailyVcEarned || 0) >= DAILY_VC_CAP) return;

              data.vcActiveSeconds = (data.vcActiveSeconds || 0) + 30;
              if (data.vcActiveSeconds >= 300) {
                data.vcActiveSeconds -= 300;
                data.dailyVcMinutes = (data.dailyVcMinutes || 0) + 5;
                const award = Math.min(VC_COIN_PER_5_MIN, DAILY_VC_CAP - (data.dailyVcEarned || 0));
                if (award > 0) {
                  data.wallet += award;
                  data.totalEarned = (data.totalEarned || 0) + award;
                  data.vcEarned = (data.vcEarned || 0) + award;
                  data.dailyVcEarned = (data.dailyVcEarned || 0) + award;
                  recordTx(data, 'MINT', award, 'Voice Chat (5m active)');
                  centralBank.totalMinted += award;
                  await saveCentralBank(db);
                }
              }
              await saveTreasury(member.id, data, db);
            });
          }
        }
      }
    } catch (err) {
      console.error('[AikoBank] VC coin tick error:', err.message);
    }
  }, 30 * 1000);

  console.log(`[AikoBank] ${BANK_NAME} (${BANK_CODE}) initialized.`);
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
  if (content.length < 3) return;

  const now = Date.now();
  const data = await getTreasury(authorId, message.author.username, db);
  if (data.frozen) return;

  const lastAt = chatCoinCooldowns.get(authorId) || data.lastChatCoinAt || 0;
  if (now - lastAt < CHAT_COIN_COOLDOWN_MS) return;

  chatCoinCooldowns.set(authorId, now);
  data.lastChatCoinAt = now;
  data.dailyEligibleMsgs = (data.dailyEligibleMsgs || 0) + 1;

  await mintCoinsToWallet(authorId, message.author.username, CHAT_COIN_AMOUNT, 'chat', 'Chat Activity', db);
}

async function handleAikoCoinsCommand(message, client, db, sendContainer) {
  const content = (message.content || '').trim();
  const clean = content.replace(/^[<-]/, '').trim();
  const args = clean.split(/\s+/);
  const cmd = (args[0] || '').toLowerCase();
  const authorId = message.author.id;
  const channelId = message.channel.id;

  const allCmds = new Set([
    'linkcategory', 'unlinkcategory', 'linkedcategories',
    'bal', 'balance', 'coins', 'treasury', 'bank',
    'deposit', 'dep', 'withdraw', 'wd',
    'transfer', 'pay', 'transactions', 'tx', 'daily',
    'bankstats', 'economy', 'mint', 'burn', 'givecoins', 'addcoins',
    'freeze', 'unfreeze', 'settax'
  ]);
  if (!allCmds.has(cmd)) return false;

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
        title: `${BANK_NAME} • Category Linking`,
        description:
          `**Linked Categories (Earn ${CURRENCY_SYMBOL} & XP):**\n${linkedList}\n\n` +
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
      await sendContainer(message, `<@${authorId}> • Linked category \`${targetId}\` for ${CURRENCY_NAME} & XP.`);
    } else {
      linkedCategories.delete(targetId);
      excludedCategories.add(targetId);
      await saveCategoryLinks(db);
      await sendContainer(message, `<@${authorId}> • Unlinked & excluded category \`${targetId}\`.`);
    }
    return true;
  }

  // Never allow economy commands in #general-chat
  if (channelId === RESTRICTED_GENERAL_CHANNEL_ID) return true;

  // Test mode gate
  if (COINS_TEST_MODE && (authorId !== MASTER_USER_ID || channelId !== TESTING_CHANNEL_ID)) {
    const msg = await sendContainer(message, `${BANK_NAME} is currently in private testing in <#${TESTING_CHANNEL_ID}> for Master.`);
    if (msg && msg.delete) setTimeout(() => msg.delete().catch(() => {}), 5000);
    return true;
  }

  // Live mode: member banking commands only allowed in #aiko-chat
  const isSupervisorCmd = ['bankstats', 'economy', 'mint', 'burn', 'givecoins', 'addcoins', 'freeze', 'unfreeze', 'settax'].includes(cmd);
  if (!COINS_TEST_MODE && !isSupervisorCmd && channelId !== AIKO_CHAT_CHANNEL_ID) {
    const msg = await sendContainer(message, `<@${authorId}> • Please use Aiko Banking commands in <#${AIKO_CHAT_CHANNEL_ID}>.`);
    if (msg && msg.delete) setTimeout(() => msg.delete().catch(() => {}), 5000);
    return true;
  }

  // Supervisor & Master Inflation Control Commands
  if (['bankstats', 'economy', 'mint', 'burn', 'givecoins', 'addcoins', 'freeze', 'unfreeze', 'settax'].includes(cmd)) {
    if (!isSupervisorOrMaster(message.member)) {
      await sendContainer(message, `<@${authorId}> • Only **Supervisors** or Master can run Central Bank management commands.`);
      return true;
    }

    if (cmd === 'bankstats' || cmd === 'economy') {
      const circulating = Math.max(0, centralBank.totalMinted - centralBank.totalBurned);
      await sendContainer(message, {
        title: `${BANK_NAME} (${BANK_CODE}) • Inflation Monitor`,
        description:
          `**Currency:** ${CURRENCY_NAME} (\`${CURRENCY_SYMBOL}\`)\n` +
          `**Circulating Supply:** \`${circulating.toLocaleString()} ${CURRENCY_SYMBOL}\`\n` +
          `**Total Minted:** \`${centralBank.totalMinted.toLocaleString()} ${CURRENCY_SYMBOL}\`\n` +
          `**Total Burned (Sinks/Taxes):** \`${centralBank.totalBurned.toLocaleString()} ${CURRENCY_SYMBOL}\`\n` +
          `**Transfer Tax Rate:** \`${centralBank.transferTaxPercent}%\` *(Collected: \`${centralBank.totalTaxCollected.toLocaleString()} ${CURRENCY_SYMBOL}\`)*\n\n` +
          `**Earning Rates:** Chat \`${CHAT_COIN_AMOUNT} ${CURRENCY_SYMBOL}/msg\` (45s cooldown) • VC \`${VC_COIN_PER_5_MIN} ${CURRENCY_SYMBOL}/5m\` (Cap \`${DAILY_VC_CAP}/day\`)`,
        footer: `Supervisor Oversight • ${BANK_NAME}`
      });
      return true;
    }

    if (cmd === 'settax') {
      const pct = parseInt(args[1], 10);
      if (isNaN(pct) || pct < 0 || pct > 25) {
        await sendContainer(message, `<@${authorId}> • Usage: \`<settax <0-25>\``);
        return true;
      }
      centralBank.transferTaxPercent = pct;
      await saveCentralBank(db);
      await logBankAction(message.guild, 'Tax Rate Updated', `<@${authorId}> set transfer tax to **${pct}%**.`);
      await sendContainer(message, `<@${authorId}> • ${BANK_NAME} transfer tax updated to **${pct}%**.`);
      return true;
    }

    const targetMember = message.mentions.members.first();
    if (!targetMember) {
      await sendContainer(message, `<@${authorId}> • Please mention a member. Example: \`<${cmd} @user 100\``);
      return true;
    }

    if (cmd === 'freeze' || cmd === 'unfreeze') {
      const isFreeze = cmd === 'freeze';
      await withUserLock(targetMember.id, async () => {
        const d = await getTreasury(targetMember.id, targetMember.user.username, db);
        d.frozen = isFreeze;
        recordTx(d, isFreeze ? 'FREEZE' : 'UNFREEZE', 0, `By ${message.author.username}`);
        await saveTreasury(targetMember.id, d, db);
      });
      await logBankAction(
        message.guild,
        isFreeze ? 'Account Frozen' : 'Account Unfrozen',
        `<@${targetMember.id}> was ${isFreeze ? 'frozen' : 'unfrozen'} by <@${authorId}>.`,
        isFreeze ? 0xef4444 : 0x22c55e
      );
      await sendContainer(message, `<@${authorId}> • ${isFreeze ? 'Froze' : 'Unfroze'} <@${targetMember.id}>'s ${BANK_NAME} account.`);
      return true;
    }

    const amount = parsePositiveInt(args.find(a => /^\d+$/.test(a)));
    if (!amount) {
      await sendContainer(message, `<@${authorId}> • Provide a valid positive whole number. Example: \`<${cmd} @user 100\``);
      return true;
    }

    if (cmd === 'mint' || cmd === 'givecoins' || cmd === 'addcoins') {
      const account = await getTreasury(targetMember.id, targetMember.user.username, db);
      if (account.frozen) {
        await sendContainer(message, `<@${authorId}> • <@${targetMember.id}>'s account is frozen. Unfreeze it first.`);
        return true;
      }
      const updated = await mintCoinsToWallet(
        targetMember.id,
        targetMember.user.username,
        amount,
        'supervisor',
        `Minted by ${message.author.username}`,
        db
      );
      await logBankAction(
        message.guild,
        'Coins Minted',
        `<@${authorId}> minted **+${amount.toLocaleString()} ${CURRENCY_SYMBOL}** to <@${targetMember.id}>.`,
        0x22c55e
      );
      await sendContainer(message, `<@${authorId}> • Minted **+${amount.toLocaleString()} ${CURRENCY_SYMBOL}** to <@${targetMember.id}> (Wallet: \`${updated.wallet.toLocaleString()} ${CURRENCY_SYMBOL}\`).`);
      return true;
    }

    if (cmd === 'burn') {
      const res = await withUserLock(targetMember.id, async () => {
        const d = await getTreasury(targetMember.id, targetMember.user.username, db);
        const totalAvail = d.wallet + d.bank;
        const burnAmt = Math.min(amount, totalAvail);
        if (burnAmt <= 0) return { burned: 0, d };

        let rem = burnAmt;
        const fromWallet = Math.min(d.wallet, rem);
        d.wallet -= fromWallet;
        rem -= fromWallet;
        if (rem > 0) d.bank -= rem;

        recordTx(d, 'BURN', -burnAmt, `Burned by ${message.author.username}`);
        centralBank.totalBurned += burnAmt;
        await Promise.all([saveTreasury(targetMember.id, d, db), saveCentralBank(db)]);
        return { burned: burnAmt, d };
      });
      await logBankAction(
        message.guild,
        'Coins Burned',
        `<@${authorId}> burned **-${res.burned.toLocaleString()} ${CURRENCY_SYMBOL}** from <@${targetMember.id}>.`,
        0xf97316
      );
      await sendContainer(message, `<@${authorId}> • Burned **-${res.burned.toLocaleString()} ${CURRENCY_SYMBOL}** from <@${targetMember.id}>'s account.`);
      return true;
    }
  }

  // Member Banking Commands
  if (cmd === 'bal' || cmd === 'balance' || cmd === 'coins' || cmd === 'treasury' || cmd === 'bank') {
    const targetMember = message.mentions.members.first() || message.member;
    const data = await getTreasury(targetMember.id, targetMember.user.username, db);
    const netWorth = data.wallet + data.bank;

    await sendContainer(message, {
      title: `${BANK_NAME} • ${targetMember.displayName}`,
      description:
        `${data.frozen ? '**ACCOUNT FROZEN BY SUPERVISOR**\n\n' : ''}` +
        `• **Wallet:** \`${data.wallet.toLocaleString()} ${CURRENCY_SYMBOL}\`\n` +
        `• **Bank Vault:** \`${data.bank.toLocaleString()} ${CURRENCY_SYMBOL}\`\n` +
        `• **Net Worth:** \`${netWorth.toLocaleString()} ${CURRENCY_SYMBOL}\`\n\n` +
        `**Today's Activity:**\n` +
        `• **Chat Earned:** \`${data.dailyChatEarned || 0} ${CURRENCY_SYMBOL}\` *(${data.dailyEligibleMsgs || 0} msgs)*\n` +
        `• **Voice (Mic Open):** \`${data.dailyVcEarned || 0} / ${DAILY_VC_CAP} ${CURRENCY_SYMBOL}\`\n` +
        `• **Daily Streak:** \`${data.dailyStreak || 0} day(s)\``,
      footer: `${BANK_NAME} (${BANK_CODE}) • ${CURRENCY_NAME}`
    });
    return true;
  }

  if (cmd === 'deposit' || cmd === 'dep') {
    const rawAmt = (args[1] || '').toLowerCase();
    const result = await withUserLock(authorId, async () => {
      const data = await getTreasury(authorId, message.author.username, db);
      if (data.frozen) return { ok: false, msg: 'Your bank account is frozen.' };

      const amount = rawAmt === 'all' ? data.wallet : parsePositiveInt(rawAmt);
      if (!amount || amount <= 0) return { ok: false, msg: 'Usage: `<deposit <amount|all>`' };
      if (data.wallet < amount) return { ok: false, msg: `Insufficient wallet funds. Wallet: \`${data.wallet.toLocaleString()} ${CURRENCY_SYMBOL}\`.` };

      data.wallet -= amount;
      data.bank += amount;
      recordTx(data, 'DEPOSIT', amount, 'Wallet -> Bank Vault');
      await saveTreasury(authorId, data, db);
      return { ok: true, amount, data };
    });

    if (!result.ok) {
      await sendContainer(message, `<@${authorId}> • ${result.msg}`);
    } else {
      await sendContainer(message, `<@${authorId}> • Deposited **${result.amount.toLocaleString()} ${CURRENCY_SYMBOL}** into ${BANK_NAME}.\n• Wallet: \`${result.data.wallet.toLocaleString()} ${CURRENCY_SYMBOL}\` • Bank: \`${result.data.bank.toLocaleString()} ${CURRENCY_SYMBOL}\``);
    }
    return true;
  }

  if (cmd === 'withdraw' || cmd === 'wd') {
    const rawAmt = (args[1] || '').toLowerCase();
    const result = await withUserLock(authorId, async () => {
      const data = await getTreasury(authorId, message.author.username, db);
      if (data.frozen) return { ok: false, msg: 'Your bank account is frozen.' };

      const amount = rawAmt === 'all' ? data.bank : parsePositiveInt(rawAmt);
      if (!amount || amount <= 0) return { ok: false, msg: 'Usage: `<withdraw <amount|all>`' };
      if (data.bank < amount) return { ok: false, msg: `Insufficient bank funds. Bank: \`${data.bank.toLocaleString()} ${CURRENCY_SYMBOL}\`.` };

      data.bank -= amount;
      data.wallet += amount;
      recordTx(data, 'WITHDRAW', amount, 'Bank Vault -> Wallet');
      await saveTreasury(authorId, data, db);
      return { ok: true, amount, data };
    });

    if (!result.ok) {
      await sendContainer(message, `<@${authorId}> • ${result.msg}`);
    } else {
      await sendContainer(message, `<@${authorId}> • Withdrew **${result.amount.toLocaleString()} ${CURRENCY_SYMBOL}** to your wallet.\n• Wallet: \`${result.data.wallet.toLocaleString()} ${CURRENCY_SYMBOL}\` • Bank: \`${result.data.bank.toLocaleString()} ${CURRENCY_SYMBOL}\``);
    }
    return true;
  }

  if (cmd === 'transfer' || cmd === 'pay') {
    const targetMember = message.mentions.members.first();
    const amount = parsePositiveInt(args.find(a => /^\d+$/.test(a)));

    if (!targetMember || !amount) {
      await sendContainer(message, `<@${authorId}> • Usage: \`<transfer @user <amount>\``);
      return true;
    }
    if (targetMember.user.bot || targetMember.id === authorId) {
      await sendContainer(message, `<@${authorId}> • You cannot transfer ${CURRENCY_SYMBOL} to yourself or a bot.`);
      return true;
    }

    const result = await withUserLocks(authorId, targetMember.id, async () => {
      const sender = await getTreasury(authorId, message.author.username, db);
      const receiver = await getTreasury(targetMember.id, targetMember.user.username, db);

      if (sender.frozen) return { ok: false, msg: 'Your account is frozen.' };
      if (receiver.frozen) return { ok: false, msg: `<@${targetMember.id}>'s account is frozen.` };
      if (sender.wallet < amount) return { ok: false, msg: `Insufficient wallet funds. Wallet: \`${sender.wallet.toLocaleString()} ${CURRENCY_SYMBOL}\`.` };

      const tax = Math.floor((amount * centralBank.transferTaxPercent) / 100);
      const netReceived = Math.max(1, amount - tax);

      sender.wallet -= amount;
      receiver.wallet += netReceived;
      recordTx(sender, 'TRANSFER_OUT', -amount, `To @${targetMember.user.username} (Tax: ${tax} ${CURRENCY_SYMBOL})`);
      recordTx(receiver, 'TRANSFER_IN', netReceived, `From @${message.author.username}`);

      centralBank.totalTaxCollected += tax;
      centralBank.totalBurned += tax;

      await Promise.all([
        saveTreasury(authorId, sender, db),
        saveTreasury(targetMember.id, receiver, db),
        saveCentralBank(db)
      ]);
      return { ok: true, amount, tax, netReceived, senderWallet: sender.wallet };
    });

    if (!result.ok) {
      await sendContainer(message, `<@${authorId}> • ${result.msg}`);
    } else {
      await sendContainer(message, {
        title: `${BANK_NAME} • Transfer Complete`,
        description:
          `<@${authorId}> sent **${result.amount.toLocaleString()} ${CURRENCY_SYMBOL}** to <@${targetMember.id}>.\n` +
          `• **Tax Burned (${centralBank.transferTaxPercent}%):** \`${result.tax.toLocaleString()} ${CURRENCY_SYMBOL}\`\n` +
          `• **Recipient Received:** \`${result.netReceived.toLocaleString()} ${CURRENCY_SYMBOL}\`\n` +
          `• **Your Wallet:** \`${result.senderWallet.toLocaleString()} ${CURRENCY_SYMBOL}\``,
        footer: `${BANK_NAME} (${BANK_CODE})`
      });
    }
    return true;
  }

  if (cmd === 'transactions' || cmd === 'tx') {
    const data = await getTreasury(authorId, message.author.username, db);
    const list = (data.transactions || []).slice(0, 10);
    const lines = list.length > 0
      ? list.map(t => {
          const sign = t.amount > 0 ? `+${t.amount}` : `${t.amount}`;
          const ts = Math.floor((t.at || Date.now()) / 1000);
          return `• \`${t.type}\` **${sign} ${CURRENCY_SYMBOL}** — ${t.note} (<t:${ts}:R>)`;
        }).join('\n')
      : 'No transactions recorded yet.';

    await sendContainer(message, {
      title: `${BANK_NAME} • Recent Transactions`,
      description: lines,
      footer: `${message.author.username} • Last ${list.length} entries`
    });
    return true;
  }

  if (cmd === 'daily') {
    const result = await withUserLock(authorId, async () => {
      const data = await getTreasury(authorId, message.author.username, db);
      if (data.frozen) return { ok: false, msg: 'Your bank account is frozen.' };

      const now = Date.now();
      const elapsed = now - (data.dailyClaimedAt || 0);
      if (elapsed < DAILY_COOLDOWN_MS) {
        const rem = DAILY_COOLDOWN_MS - elapsed;
        const hrs = Math.floor(rem / 3600000);
        const mins = Math.floor((rem % 3600000) / 60000);
        return { ok: false, msg: `Already claimed today. Come back in **${hrs}h ${mins}m**.` };
      }

      const withinStreak = elapsed < DAILY_COOLDOWN_MS * 2;
      const nextStreak = withinStreak ? Math.min(7, (data.dailyStreak || 0) + 1) : 1;
      const reward = DAILY_BASE_COINS + (nextStreak - 1) * DAILY_STREAK_BONUS;

      data.dailyClaimedAt = now;
      data.dailyStreak = nextStreak;
      data.wallet += reward;
      data.totalEarned = (data.totalEarned || 0) + reward;
      recordTx(data, 'DAILY', reward, `Daily Claim (Streak ${nextStreak})`);
      centralBank.totalMinted += reward;

      await Promise.all([saveTreasury(authorId, data, db), saveCentralBank(db)]);
      return { ok: true, reward, nextStreak, wallet: data.wallet };
    });

    if (!result.ok) {
      await sendContainer(message, `<@${authorId}> • ${result.msg}`);
    } else {
      await sendContainer(message, {
        title: `${BANK_NAME} • Daily Reward Claimed`,
        description:
          `<@${authorId}> received **+${result.reward.toLocaleString()} ${CURRENCY_SYMBOL}**.\n` +
          `• **Streak:** \`${result.nextStreak} day(s)\`\n` +
          `• **Wallet Balance:** \`${result.wallet.toLocaleString()} ${CURRENCY_SYMBOL}\``,
        footer: `${BANK_NAME} (${BANK_CODE})`
      });
    }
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
  mintCoinsToWallet,
  spendFromWallet,
  isChannelLinkedForCoins,
  isSupervisorOrMaster,
  withUserLock,
  withUserLocks,
  parsePositiveInt,
  recordTx,
  logBankAction,
  saveCentralBank,
  centralBank,
  BANK_NAME,
  BANK_CODE,
  CURRENCY_NAME,
  CURRENCY_SYMBOL,
  AIKO_CATEGORY_ID,
  AIKO_CHAT_CHANNEL_ID,
  AIKO_SHOP_CHANNEL_ID,
  HALL_OF_DESIGN_CHANNEL_ID,
  NITRO_VC_HUB_ID,
  TESTING_CHANNEL_ID,
  RESTRICTED_GENERAL_CHANNEL_ID,
  MASTER_USER_ID,
  COINS_TEST_MODE
};
