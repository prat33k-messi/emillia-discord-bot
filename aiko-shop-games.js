const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  TextDisplayBuilder,
  SeparatorBuilder,
  MessageFlags
} = require('discord.js');
const {
  getTreasury,
  saveTreasury,
  mintCoinsToWallet,
  spendFromWallet,
  isChannelLinkedForCoins,
  withUserLocks,
  parsePositiveInt,
  recordTx,
  saveCentralBank,
  centralBank,
  BANK_NAME,
  CURRENCY_SYMBOL,
  AIKO_CHAT_CHANNEL_ID,
  AIKO_SHOP_CHANNEL_ID,
  TESTING_CHANNEL_ID,
  RESTRICTED_GENERAL_CHANNEL_ID,
  MASTER_USER_ID,
  COINS_TEST_MODE
} = require('./aiko-coins-feature');

const SHOP_ITEMS = [
  { id: 'sakura', category: 'card', name: 'Sakura Blossom Card', price: 1000, desc: 'Soft sakura pink theme for Aura/IQ/Avatar cards' },
  { id: 'cyber', category: 'card', name: 'Neon Cyber Card', price: 2000, desc: 'Electric cyan and magenta theme for Aura/IQ/Avatar cards' },
  { id: 'oni', category: 'card', name: 'Crimson Oni Card', price: 3500, desc: 'Deep crimson and dark obsidian theme for Aura/IQ/Avatar cards' },
  { id: 'sovereign', category: 'card', name: 'Golden Sovereign Card', price: 5000, desc: 'Royal gold theme for Aura/IQ/Avatar cards' },
  { id: 'bronze', category: 'role', name: 'Bronze Tier', roleName: 'Bronze Tier', color: '#cd7f32', price: 1500, desc: 'Bronze supporter badge role' },
  { id: 'silver', category: 'role', name: 'Silver Tier', roleName: 'Silver Tier', color: '#cbd5e1', price: 3500, desc: 'Silver supporter badge role' },
  { id: 'gold', category: 'role', name: 'Gold Tier', roleName: 'Gold Tier', color: '#f5b041', price: 7500, desc: 'Gold supporter badge role' },
  { id: 'diamond', category: 'role', name: 'Diamond Tier', roleName: 'Diamond Tier', color: '#38bdf8', price: 15000, desc: 'Diamond elite badge role' },
  { id: 'family_gold', category: 'perk', name: 'Golden Family Frame', price: 2500, desc: 'Unlocks golden border perk for your Family Tree' }
];

const CUSTOM_ROLE_CREATE_PRICE = 12000;
const CUSTOM_ROLE_EDIT_PRICE = 2000;
const WORK_COOLDOWN_MS = 5 * 60 * 1000;
const GAMBLE_COOLDOWN_MS = 15 * 1000;
const MIN_BET = 50;
const MAX_BET = 2500;
const DROP_EVERY_N_MSGS = 35;

const workCooldowns = new Map();
const gambleCooldowns = new Map();
const channelMsgCounters = new Map();
const activeDrops = new Map();
const activeBjGames = new Map();
const activeTrades = new Map();

const WORK_JOBS = [
  'delivered ramen across AniPedia',
  'guarded the Shrine Gate',
  'sorted rare manga volumes',
  'brewed stamina potions',
  'scouted the Guild Dungeon',
  'crafted katana charms'
];

const BLOCKED_ROLE_WORDS = ['admin', 'owner', 'moderator', 'supervisor', 'staff', 'shogun', 'founder', 'manager'];
// Too short to match anywhere, they'd block names like "Modern" or "Robot"
const BLOCKED_SHORT_WORDS = /(^|[^a-z])(mod|bot)s?([^a-z]|$)/i;

function buildContainerPayload({ title, description, footer, components = [], ephemeral = false }) {
  const container = new ContainerBuilder();
  if (title) {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(`**${title}**`));
  }
  if (description) {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(description));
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

function drawCard() {
  const ranks = ['2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A'];
  const suits = ['S', 'H', 'D', 'C'];
  return {
    rank: ranks[Math.floor(Math.random() * ranks.length)],
    suit: suits[Math.floor(Math.random() * suits.length)]
  };
}

function handValue(cards) {
  let total = 0;
  let aces = 0;
  for (const c of cards) {
    if (c.rank === 'A') { total += 11; aces += 1; }
    else if (['K', 'Q', 'J'].includes(c.rank)) total += 10;
    else total += parseInt(c.rank, 10);
  }
  while (total > 21 && aces > 0) {
    total -= 10;
    aces -= 1;
  }
  return total;
}

function formatHand(cards, hideSecond = false) {
  if (hideSecond && cards.length >= 2) {
    return `\`${cards[0].rank}${cards[0].suit}\` \`[?]\``;
  }
  return cards.map(c => `\`${c.rank}${c.suit}\``).join(' ');
}

async function maybeSpawnCoinDrop(message, db, sendContainer) {
  if (!message || !message.guild || message.author.bot) return;
  if (message.channel.id === RESTRICTED_GENERAL_CHANNEL_ID) return;
  if (COINS_TEST_MODE && (message.channel.id !== TESTING_CHANNEL_ID || message.author.id !== MASTER_USER_ID)) return;
  if (!isChannelLinkedForCoins(message.channel)) return;

  const content = (message.content || '').trim();
  if (content.startsWith('<') || content.startsWith('-') || content.startsWith('/')) return;

  const chId = message.channel.id;
  const count = (channelMsgCounters.get(chId) || 0) + 1;
  channelMsgCounters.set(chId, count);

  if (count < DROP_EVERY_N_MSGS) return;
  channelMsgCounters.set(chId, 0);

  const dropId = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  const amount = Math.floor(Math.random() * 201) + 100; // 100 - 300 AC
  activeDrops.set(dropId, { amount, claimed: false, expiresAt: Date.now() + 90 * 1000 });

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`aiko_drop_${dropId}`)
      .setLabel(`Claim ${amount} AC`)
      .setStyle(ButtonStyle.Success)
  );

  const payload = buildContainerPayload({
    title: 'Aiko Coin Chest Dropped',
    description: `First member to click below claims **${amount} ${CURRENCY_SYMBOL}**.`,
    footer: `${BANK_NAME} • Expires in 90s`,
    components: [row]
  });

  await message.channel.send(payload).catch(() => {});
}

function buildShopDescription() {
  const cardLines = SHOP_ITEMS.filter(i => i.category === 'card')
    .map(i => `• \`${i.id}\` — **${i.name}** (\`${i.price.toLocaleString()} ${CURRENCY_SYMBOL}\`)`)
    .join('\n');
  const roleLines = SHOP_ITEMS.filter(i => i.category === 'role')
    .map(i => `• \`${i.id}\` — **${i.name}** (\`${i.price.toLocaleString()} ${CURRENCY_SYMBOL}\`)`)
    .join('\n');
  const perkLines = SHOP_ITEMS.filter(i => i.category === 'perk')
    .map(i => `• \`${i.id}\` — **${i.name}** (\`${i.price.toLocaleString()} ${CURRENCY_SYMBOL}\`)`)
    .join('\n');

  return (
    `**Card Designs (Aura, IQ & Avatar)**\n${cardLines}\n\n` +
    `**Supporter Role Tiers**\n${roleLines}\n\n` +
    `**Custom Role (Your Own Name & Color)**\n` +
    `• \`<customrole <name> <#hex>\` — Create your own role (**\`${CUSTOM_ROLE_CREATE_PRICE.toLocaleString()} ${CURRENCY_SYMBOL}\`**)\n` +
    `• Edit existing custom role later (**\`${CUSTOM_ROLE_EDIT_PRICE.toLocaleString()} ${CURRENCY_SYMBOL}\`**)\n\n` +
    `**Perks**\n${perkLines}\n\n` +
    `**How to Buy:** \`<buy <itemId>\` • **Equip Card:** \`<equip <cardId>\``
  );
}

async function handleShopAndGamesCommand(message, client, db, sendContainer) {
  const content = (message.content || '').trim();
  const clean = content.replace(/^[<-]/, '').trim();
  const args = clean.split(/\s+/);
  const cmd = (args[0] || '').toLowerCase();
  const authorId = message.author.id;
  const channelId = message.channel.id;

  const supported = new Set([
    'shop', 'setupshop', 'buy', 'equip', 'inventory', 'inv',
    'customrole', 'quests', 'work',
    'cf', 'coinflip', 'slots', 'bj', 'blackjack', 'trade'
  ]);
  if (!supported.has(cmd)) return false;

  // Never allow economy/shop/game commands in #general-chat
  if (channelId === RESTRICTED_GENERAL_CHANNEL_ID) return true;

  if (COINS_TEST_MODE && (authorId !== MASTER_USER_ID || channelId !== TESTING_CHANNEL_ID)) {
    const msg = await sendContainer(message, `Aiko Shop & Games are currently in private testing in <#${TESTING_CHANNEL_ID}> for Master.`);
    if (msg && msg.delete) setTimeout(() => msg.delete().catch(() => {}), 5000);
    return true;
  }

  // Live mode: only allow in #aiko-chat (or #aiko-shop for shop/buy/equip/customrole/inv)
  const shopAllowedCmds = new Set(['shop', 'buy', 'equip', 'inventory', 'inv', 'customrole']);
  const allowedInShop = shopAllowedCmds.has(cmd) && channelId === AIKO_SHOP_CHANNEL_ID;
  if (!COINS_TEST_MODE && channelId !== AIKO_CHAT_CHANNEL_ID && !allowedInShop) {
    const msg = await sendContainer(message, `<@${authorId}> • Please use Aiko Shop & Game commands in <#${AIKO_CHAT_CHANNEL_ID}>.`);
    if (msg && msg.delete) setTimeout(() => msg.delete().catch(() => {}), 5000);
    return true;
  }

  // <shop / <setupshop
  if (cmd === 'shop' || cmd === 'setupshop') {
    const targetCh = (cmd === 'setupshop' && authorId === MASTER_USER_ID)
      ? (message.guild.channels.cache.get(AIKO_SHOP_CHANNEL_ID) || message.channel)
      : message.channel;

    await sendContainer(targetCh, {
      title: `${BANK_NAME} • Aiko Shop`,
      description: buildShopDescription(),
      footer: `All purchases burn ${CURRENCY_SYMBOL} to keep the economy balanced`
    });
    if (targetCh !== message.channel) {
      await sendContainer(message, `<@${authorId}> • Posted the Aiko Shop panel in <#${targetCh.id}>.`);
    }
    return true;
  }

  // <inventory / <inv
  if (cmd === 'inventory' || cmd === 'inv') {
    const data = await getTreasury(authorId, message.author.username, db);
    const themes = (data.ownedThemes || []).map(id => `\`${id}\``).join(', ') || 'None';
    const customRoleStr = data.customRoleId ? `<@&${data.customRoleId}>` : 'None';
    await sendContainer(message, {
      title: `${message.member.displayName}'s Inventory`,
      description:
        `• **Owned Card Themes:** ${themes}\n` +
        `• **Equipped Theme:** \`${data.equippedTheme || 'default'}\`\n` +
        `• **Custom Role:** ${customRoleStr}\n` +
        `• **Family Gold Frame:** ${data.familyFrameOwned ? 'Unlocked' : 'Not owned'}`,
      footer: 'Use <equip <themeId> to switch your equipped card theme'
    });
    return true;
  }

  // <equip <themeId>
  if (cmd === 'equip') {
    const themeId = (args[1] || '').toLowerCase();
    const data = await getTreasury(authorId, message.author.username, db);
    if (themeId !== 'default' && !(data.ownedThemes || []).includes(themeId)) {
      await sendContainer(message, `<@${authorId}> • You do not own \`${themeId}\` yet. Check \`<shop\`.`);
      return true;
    }
    data.equippedTheme = themeId;
    await saveTreasury(authorId, data, db);
    await sendContainer(message, `<@${authorId}> • Equipped card theme: **\`${themeId}\`**.`);
    return true;
  }

  // <buy <itemId>
  if (cmd === 'buy') {
    const itemId = (args[1] || '').toLowerCase();
    const item = SHOP_ITEMS.find(i => i.id === itemId);
    if (!item) {
      await sendContainer(message, `<@${authorId}> • Item not found. Check \`<shop\` for valid item IDs.`);
      return true;
    }

    const current = await getTreasury(authorId, message.author.username, db);
    if (item.category === 'card' && (current.ownedThemes || []).includes(item.id)) {
      await sendContainer(message, `<@${authorId}> • You already own **${item.name}**. Use \`<equip ${item.id}\`.`);
      return true;
    }
    if (item.category === 'perk' && item.id === 'family_gold' && current.familyFrameOwned) {
      await sendContainer(message, `<@${authorId}> • You already own **${item.name}**.`);
      return true;
    }
    if (item.category === 'role' && message.member.roles.cache.some(r => r.name.toLowerCase() === item.roleName.toLowerCase())) {
      await sendContainer(message, `<@${authorId}> • You already have the **${item.roleName}** role.`);
      return true;
    }

    const spend = await spendFromWallet(authorId, message.author.username, item.price, `Shop: ${item.name}`, db);
    if (!spend.ok) {
      await sendContainer(message, `<@${authorId}> • ${spend.error}`);
      return true;
    }

    const updated = spend.data;
    if (item.category === 'card') {
      updated.ownedThemes = [...new Set([...(updated.ownedThemes || []), item.id])];
      updated.equippedTheme = item.id;
      await saveTreasury(authorId, updated, db);
      await sendContainer(message, `<@${authorId}> • Purchased & equipped **${item.name}** for **${item.price.toLocaleString()} ${CURRENCY_SYMBOL}**.`);
    } else if (item.category === 'perk') {
      updated.familyFrameOwned = true;
      await saveTreasury(authorId, updated, db);
      await sendContainer(message, `<@${authorId}> • Unlocked **${item.name}** for **${item.price.toLocaleString()} ${CURRENCY_SYMBOL}**.`);
    } else if (item.category === 'role') {
      try {
        let role = message.guild.roles.cache.find(r => r.name.toLowerCase() === item.roleName.toLowerCase());
        if (!role) {
          role = await message.guild.roles.create({
            name: item.roleName,
            color: item.color,
            reason: `Aiko Shop purchase by ${message.author.tag}`
          });
        }
        await message.member.roles.add(role, 'Purchased in Aiko Shop');
        await sendContainer(message, `<@${authorId}> • Purchased & received **${role.name}** for **${item.price.toLocaleString()} ${CURRENCY_SYMBOL}**.`);
      } catch (err) {
        await mintCoinsToWallet(authorId, message.author.username, item.price, 'refund', `Refund: ${item.name}`, db);
        await sendContainer(message, `<@${authorId}> • Role error (${err.message}). Your **${item.price.toLocaleString()} ${CURRENCY_SYMBOL}** was refunded.`);
      }
    }
    return true;
  }

  // <customrole <name> <#hex>
  if (cmd === 'customrole') {
    const hexArg = args.find(a => /^#[0-9a-fA-F]{6}$/.test(a));
    const nameArgs = args.slice(1).filter(a => a !== hexArg);
    const roleName = nameArgs.join(' ').trim().slice(0, 32);

    if (!roleName || !hexArg) {
      await sendContainer(message, `<@${authorId}> • Usage: \`<customrole <Role Name> <#HEX>\` (e.g. \`<customrole Shadow Monarch #9B59B6\`)`);
      return true;
    }
    if (BLOCKED_SHORT_WORDS.test(roleName) || BLOCKED_ROLE_WORDS.some(w => roleName.toLowerCase().includes(w))) {
      await sendContainer(message, `<@${authorId}> • That role name is reserved and cannot be used.`);
      return true;
    }

    const data = await getTreasury(authorId, message.author.username, db);
    const existingRole = data.customRoleId ? message.guild.roles.cache.get(data.customRoleId) : null;
    const price = existingRole ? CUSTOM_ROLE_EDIT_PRICE : CUSTOM_ROLE_CREATE_PRICE;

    const spend = await spendFromWallet(authorId, message.author.username, price, existingRole ? 'Custom Role Edit' : 'Custom Role Create', db);
    if (!spend.ok) {
      await sendContainer(message, `<@${authorId}> • ${spend.error} (Need \`${price.toLocaleString()} ${CURRENCY_SYMBOL}\`)`);
      return true;
    }

    try {
      let role = existingRole;
      if (role) {
        await role.edit({ name: roleName, color: hexArg }, `Custom role edited by ${message.author.tag}`);
      } else {
        role = await message.guild.roles.create({
          name: roleName,
          color: hexArg,
          reason: `Custom role bought by ${message.author.tag}`
        });
        await message.member.roles.add(role, 'Custom role purchase');
      }
      spend.data.customRoleId = role.id;
      spend.data.customRoleName = role.name;
      spend.data.customRoleColor = hexArg;
      await saveTreasury(authorId, spend.data, db);
      await sendContainer(message, `<@${authorId}> • ${existingRole ? 'Updated' : 'Created & equipped'} your custom role <@&${role.id}> for **${price.toLocaleString()} ${CURRENCY_SYMBOL}**.`);
    } catch (err) {
      await mintCoinsToWallet(authorId, message.author.username, price, 'refund', 'Custom Role Refund', db);
      await sendContainer(message, `<@${authorId}> • Could not create/update role (${err.message}). Refunded **${price.toLocaleString()} ${CURRENCY_SYMBOL}**.`);
    }
    return true;
  }

  // <quests
  if (cmd === 'quests') {
    const data = await getTreasury(authorId, message.author.username, db);
    const quests = [
      { id: 'q_chat15', name: 'Chatterbox (15 eligible msgs)', progress: data.dailyEligibleMsgs || 0, target: 15, reward: 200 },
      { id: 'q_vc15', name: 'Voice Regular (15 mins unmuted VC)', progress: data.dailyVcMinutes || 0, target: 15, reward: 250 }
    ];

    let claimedNow = 0;
    const lines = [];
    for (const q of quests) {
      const already = (data.claimedQuests || []).includes(q.id);
      const done = q.progress >= q.target;
      if (done && !already) {
        data.claimedQuests.push(q.id);
        claimedNow += q.reward;
      }
      const status = (already || done) ? 'Claimed' : `${Math.min(q.progress, q.target)}/${q.target}`;
      lines.push(`• **${q.name}** — \`+${q.reward} ${CURRENCY_SYMBOL}\` (${status})`);
    }

    if (claimedNow > 0) {
      await saveTreasury(authorId, data, db);
      await mintCoinsToWallet(authorId, message.author.username, claimedNow, 'quest', 'Daily Quests Claimed', db);
    }

    await sendContainer(message, {
      title: `Daily Quests • ${message.member.displayName}`,
      description: lines.join('\n') + (claimedNow > 0 ? `\n\n**Auto-claimed +${claimedNow} ${CURRENCY_SYMBOL}.**` : ''),
      footer: 'Quests reset daily at 00:00 UTC'
    });
    return true;
  }

  // <work
  if (cmd === 'work') {
    const now = Date.now();
    const last = workCooldowns.get(authorId) || 0;
    if (now - last < WORK_COOLDOWN_MS) {
      const secs = Math.ceil((WORK_COOLDOWN_MS - (now - last)) / 1000);
      await sendContainer(message, `<@${authorId}> • You can work again in **${Math.floor(secs / 60)}m ${secs % 60}s**.`);
      return true;
    }

    workCooldowns.set(authorId, now);
    const earned = Math.floor(Math.random() * 51) + 40; // 40 - 90 AC
    const job = WORK_JOBS[Math.floor(Math.random() * WORK_JOBS.length)];
    const updated = await mintCoinsToWallet(authorId, message.author.username, earned, 'work', 'Work Shift', db);
    await sendContainer(message, `<@${authorId}> • You ${job} and earned **+${earned} ${CURRENCY_SYMBOL}**. *(Wallet: \`${updated.wallet.toLocaleString()} ${CURRENCY_SYMBOL}\`)*`);
    return true;
  }

  // Gambling
  if (['cf', 'coinflip', 'slots', 'bj', 'blackjack'].includes(cmd)) {
    const now = Date.now();
    const last = gambleCooldowns.get(authorId) || 0;
    if (now - last < GAMBLE_COOLDOWN_MS) {
      const secs = Math.ceil((GAMBLE_COOLDOWN_MS - (now - last)) / 1000);
      await sendContainer(message, `<@${authorId}> • Slow down. Wait **${secs}s** before your next bet.`);
      return true;
    }

    const bet = parsePositiveInt(args.find(a => /^\d+$/.test(a)));
    if (!bet || bet < MIN_BET || bet > MAX_BET) {
      await sendContainer(message, `<@${authorId}> • Bet must be between **${MIN_BET}** and **${MAX_BET.toLocaleString()} ${CURRENCY_SYMBOL}**.`);
      return true;
    }

    const wager = await spendFromWallet(authorId, message.author.username, bet, `Bet: ${cmd}`, db);
    if (!wager.ok) {
      await sendContainer(message, `<@${authorId}> • ${wager.error}`);
      return true;
    }
    gambleCooldowns.set(authorId, now);

    if (cmd === 'cf' || cmd === 'coinflip') {
      const pick = args.slice(1).some(a => /^t(ails?)?$/i.test(a)) ? 'tails' : 'heads';
      const win = Math.random() < 0.48;
      const landed = win ? pick : (pick === 'heads' ? 'tails' : 'heads');
      if (win) {
        const payout = bet * 2;
        const updated = await mintCoinsToWallet(authorId, message.author.username, payout, 'gamble', 'Coinflip Win', db);
        await sendContainer(message, `<@${authorId}> • Landed on **${landed.toUpperCase()}**. You won **+${bet.toLocaleString()} ${CURRENCY_SYMBOL}** *(Wallet: \`${updated.wallet.toLocaleString()} ${CURRENCY_SYMBOL}\`)*.`);
      } else {
        await sendContainer(message, `<@${authorId}> • Landed on **${landed.toUpperCase()}**. You lost **-${bet.toLocaleString()} ${CURRENCY_SYMBOL}** *(burned to ${BANK_NAME})*.`);
      }
      return true;
    }

    if (cmd === 'slots') {
      const symbols = ['SAKURA', 'KATANA', 'STAR', 'GEM', 'CROWN'];
      const r1 = symbols[Math.floor(Math.random() * symbols.length)];
      const r2 = symbols[Math.floor(Math.random() * symbols.length)];
      const r3 = symbols[Math.floor(Math.random() * symbols.length)];
      let mult = 0;
      if (r1 === r2 && r2 === r3) mult = r1 === 'CROWN' ? 5 : (r1 === 'GEM' ? 3 : 2.5);
      else if (r1 === r2 || r2 === r3 || r1 === r3) mult = 1.3;

      const payout = Math.floor(bet * mult);
      if (payout > 0) {
        const updated = await mintCoinsToWallet(authorId, message.author.username, payout, 'gamble', 'Slots Win', db);
        await sendContainer(message, {
          title: 'Aiko Slots',
          description: `**[ ${r1} | ${r2} | ${r3} ]**\n\nYou won **${payout.toLocaleString()} ${CURRENCY_SYMBOL}**. *(Wallet: \`${updated.wallet.toLocaleString()} ${CURRENCY_SYMBOL}\`)*`
        });
      } else {
        await sendContainer(message, {
          title: 'Aiko Slots',
          description: `**[ ${r1} | ${r2} | ${r3} ]**\n\nLost **-${bet.toLocaleString()} ${CURRENCY_SYMBOL}** *(burned to ${BANK_NAME})*.`
        });
      }
      return true;
    }

    if (cmd === 'bj' || cmd === 'blackjack') {
      const player = [drawCard(), drawCard()];
      const dealer = [drawCard(), drawCard()];
      const pVal = handValue(player);

      if (pVal === 21) {
        const payout = Math.floor(bet * 2.5);
        const updated = await mintCoinsToWallet(authorId, message.author.username, payout, 'gamble', 'Blackjack 21', db);
        await sendContainer(message, {
          title: 'Blackjack',
          description: `**Your Hand:** ${formatHand(player)} (\`21\`)\n**Dealer:** ${formatHand(dealer)} (\`${handValue(dealer)}\`)\n\nNatural Blackjack. Won **${payout.toLocaleString()} ${CURRENCY_SYMBOL}**. *(Wallet: \`${updated.wallet.toLocaleString()}\`)*`
        });
        return true;
      }

      const gameId = `${Date.now()}_${authorId}`;
      activeBjGames.set(gameId, { authorId, username: message.author.username, bet, player, dealer });

      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`aiko_bj_hit_${gameId}`).setLabel('Hit').setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId(`aiko_bj_stand_${gameId}`).setLabel('Stand').setStyle(ButtonStyle.Secondary)
      );

      await message.reply(buildContainerPayload({
        title: `Aiko Blackjack • Bet: ${bet} ${CURRENCY_SYMBOL}`,
        description: `• **Your Hand:** ${formatHand(player)} (\`${pVal}\`)\n• **Dealer:** ${formatHand(dealer, true)}`,
        components: [row]
      }));
      return true;
    }
  }

  // <trade @user <amount>
  if (cmd === 'trade') {
    const targetMember = message.mentions.members.first();
    const amount = parsePositiveInt(args.find(a => /^\d+$/.test(a)));
    if (!targetMember || !amount) {
      await sendContainer(message, `<@${authorId}> • Usage: \`<trade @user <amount>\``);
      return true;
    }
    if (targetMember.user.bot || targetMember.id === authorId) {
      await sendContainer(message, `<@${authorId}> • Cannot trade with yourself or a bot.`);
      return true;
    }

    const sender = await getTreasury(authorId, message.author.username, db);
    if (sender.wallet < amount) {
      await sendContainer(message, `<@${authorId}> • Insufficient wallet balance. Wallet: \`${sender.wallet.toLocaleString()} ${CURRENCY_SYMBOL}\`.`);
      return true;
    }

    const tradeId = `${Date.now()}_${authorId}`;
    activeTrades.set(tradeId, { fromId: authorId, fromName: message.author.username, toId: targetMember.id, toName: targetMember.user.username, amount });

    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`aiko_trade_accept_${tradeId}`).setLabel('Accept Trade').setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`aiko_trade_cancel_${tradeId}`).setLabel('Cancel').setStyle(ButtonStyle.Danger)
    );

    await message.reply(buildContainerPayload({
      title: 'P2P Trade Offer',
      description: `<@${authorId}> offers **${amount.toLocaleString()} ${CURRENCY_SYMBOL}** to <@${targetMember.id}> *(${centralBank.transferTaxPercent}% tax applies)*.`,
      components: [row]
    }));
    return true;
  }

  return false;
}

async function handleShopAndGamesButton(interaction, db) {
  const id = interaction.customId || '';
  if (!id.startsWith('aiko_drop_') && !id.startsWith('aiko_bj_') && !id.startsWith('aiko_trade_')) return false;

  if (interaction.channelId === RESTRICTED_GENERAL_CHANNEL_ID) return true;

  if (COINS_TEST_MODE && interaction.user.id !== MASTER_USER_ID) {
    await interaction.reply(buildContainerPayload({
      description: 'Aiko Economy is currently in Master testing mode.',
      ephemeral: true
    }));
    return true;
  }

  // Coin Drop Claim
  if (id.startsWith('aiko_drop_')) {
    const dropId = id.replace('aiko_drop_', '');
    const drop = activeDrops.get(dropId);
    if (!drop || drop.claimed || Date.now() > drop.expiresAt) {
      await interaction.reply(buildContainerPayload({
        description: 'This coin chest has already been claimed or expired.',
        ephemeral: true
      }));
      return true;
    }
    drop.claimed = true;
    activeDrops.delete(dropId);

    const updated = await mintCoinsToWallet(interaction.user.id, interaction.user.username, drop.amount, 'drop', 'Chat Coin Drop', db);
    await interaction.update(buildContainerPayload({
      title: 'Coin Chest Claimed',
      description: `<@${interaction.user.id}> claimed **+${drop.amount} ${CURRENCY_SYMBOL}**. *(Wallet: \`${updated.wallet.toLocaleString()} ${CURRENCY_SYMBOL}\`)*`,
      footer: BANK_NAME
    }));
    return true;
  }

  // Blackjack Buttons
  if (id.startsWith('aiko_bj_')) {
    const isHit = id.startsWith('aiko_bj_hit_');
    const gameId = id.replace(isHit ? 'aiko_bj_hit_' : 'aiko_bj_stand_', '');
    const game = activeBjGames.get(gameId);
    if (!game) {
      await interaction.reply(buildContainerPayload({ description: 'This Blackjack game has expired.', ephemeral: true }));
      return true;
    }
    if (interaction.user.id !== game.authorId) {
      await interaction.reply(buildContainerPayload({ description: 'Only the player who started this game can click.', ephemeral: true }));
      return true;
    }

    if (isHit) {
      game.player.push(drawCard());
      const pVal = handValue(game.player);
      if (pVal > 21) {
        activeBjGames.delete(gameId);
        await interaction.update(buildContainerPayload({
          title: 'Blackjack • Bust',
          description: `• **Your Hand:** ${formatHand(game.player)} (\`${pVal}\`)\n• **Dealer:** ${formatHand(game.dealer)} (\`${handValue(game.dealer)}\`)\n\nLost **-${game.bet.toLocaleString()} ${CURRENCY_SYMBOL}**.`
        }));
        return true;
      }
      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`aiko_bj_hit_${gameId}`).setLabel('Hit').setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId(`aiko_bj_stand_${gameId}`).setLabel('Stand').setStyle(ButtonStyle.Secondary)
      );
      await interaction.update(buildContainerPayload({
        title: `Aiko Blackjack • Bet: ${game.bet} ${CURRENCY_SYMBOL}`,
        description: `• **Your Hand:** ${formatHand(game.player)} (\`${pVal}\`)\n• **Dealer:** ${formatHand(game.dealer, true)}`,
        components: [row]
      }));
      return true;
    }

    activeBjGames.delete(gameId);
    while (handValue(game.dealer) < 17) {
      game.dealer.push(drawCard());
    }
    const pVal = handValue(game.player);
    const dVal = handValue(game.dealer);

    let outcome = '';
    if (dVal > 21 || pVal > dVal) {
      const payout = game.bet * 2;
      const updated = await mintCoinsToWallet(game.authorId, game.username, payout, 'gamble', 'Blackjack Win', db);
      outcome = `You won **+${game.bet.toLocaleString()} ${CURRENCY_SYMBOL}**. *(Wallet: \`${updated.wallet.toLocaleString()} ${CURRENCY_SYMBOL}\`)*`;
    } else if (pVal === dVal) {
      const updated = await mintCoinsToWallet(game.authorId, game.username, game.bet, 'gamble', 'Blackjack Push', db);
      outcome = `Push. Your **${game.bet.toLocaleString()} ${CURRENCY_SYMBOL}** was returned. *(Wallet: \`${updated.wallet.toLocaleString()} ${CURRENCY_SYMBOL}\`)*`;
    } else {
      outcome = `Dealer wins. Lost **-${game.bet.toLocaleString()} ${CURRENCY_SYMBOL}**.`;
    }

    await interaction.update(buildContainerPayload({
      title: 'Blackjack Result',
      description: `• **Your Hand:** ${formatHand(game.player)} (\`${pVal}\`)\n• **Dealer:** ${formatHand(game.dealer)} (\`${dVal}\`)\n\n${outcome}`
    }));
    return true;
  }

  // P2P Trade Buttons
  if (id.startsWith('aiko_trade_')) {
    const isAccept = id.startsWith('aiko_trade_accept_');
    const tradeId = id.replace(isAccept ? 'aiko_trade_accept_' : 'aiko_trade_cancel_', '');
    const trade = activeTrades.get(tradeId);
    if (!trade) {
      await interaction.reply(buildContainerPayload({ description: 'This trade offer has expired.', ephemeral: true }));
      return true;
    }

    if (!isAccept) {
      if (interaction.user.id !== trade.fromId && interaction.user.id !== trade.toId) {
        await interaction.reply(buildContainerPayload({ description: 'Only trade participants can cancel.', ephemeral: true }));
        return true;
      }
      activeTrades.delete(tradeId);
      await interaction.update(buildContainerPayload({ title: 'Trade Cancelled', description: 'The trade offer was cancelled.' }));
      return true;
    }

    if (interaction.user.id !== trade.toId) {
      await interaction.reply(buildContainerPayload({ description: `Only <@${trade.toId}> can accept this trade.`, ephemeral: true }));
      return true;
    }
    activeTrades.delete(tradeId);

    const res = await withUserLocks(trade.fromId, trade.toId, async () => {
      const sender = await getTreasury(trade.fromId, trade.fromName, db);
      const receiver = await getTreasury(trade.toId, trade.toName, db);
      if (sender.frozen || receiver.frozen) return { ok: false, msg: 'One of the accounts is frozen.' };
      if (sender.wallet < trade.amount) return { ok: false, msg: 'Sender no longer has enough AC in wallet.' };

      const tax = Math.floor((trade.amount * centralBank.transferTaxPercent) / 100);
      const net = Math.max(1, trade.amount - tax);
      sender.wallet -= trade.amount;
      receiver.wallet += net;
      recordTx(sender, 'TRADE_OUT', -trade.amount, `Trade to @${trade.toName}`);
      recordTx(receiver, 'TRADE_IN', net, `Trade from @${trade.fromName}`);
      centralBank.totalTaxCollected += tax;
      centralBank.totalBurned += tax;

      await Promise.all([
        saveTreasury(trade.fromId, sender, db),
        saveTreasury(trade.toId, receiver, db),
        saveCentralBank(db)
      ]);
      return { ok: true, tax, net };
    });

    if (!res.ok) {
      await interaction.update(buildContainerPayload({ title: 'Trade Failed', description: res.msg }));
    } else {
      await interaction.update(buildContainerPayload({
        title: 'Trade Complete',
        description: `<@${trade.toId}> received **${res.net.toLocaleString()} ${CURRENCY_SYMBOL}** *(Tax burned: \`${res.tax.toLocaleString()} ${CURRENCY_SYMBOL}\`)*.`,
        footer: BANK_NAME
      }));
    }
    return true;
  }

  return false;
}

module.exports = {
  maybeSpawnCoinDrop,
  handleShopAndGamesCommand,
  handleShopAndGamesButton,
  SHOP_ITEMS
};
