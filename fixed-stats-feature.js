/**
 * Fixed Stats Feature (Aura & IQ) with Decimal Precision & Gacha Rarity
 * - 95.1 - 100.0: Exactly 1 in 120 (0.833%)
 * - 90.1 - 95.0: Exactly 1 in 80 (1.250%)
 * - Decimal precision (e.g. 64.2%, 92.8%, 98.7%)
 * - Fix & Remove button controls with Firestore persistence
 */

const { ActionRowBuilder, ButtonBuilder, ButtonStyle, ContainerBuilder, TextDisplayBuilder, MediaGalleryBuilder, MediaGalleryItemBuilder, SeparatorBuilder, MessageFlags, ComponentType } = require('discord.js');

function buildContainerPayload(text, ephemeral = true) {
  const container = new ContainerBuilder();
  container.addTextDisplayComponents(new TextDisplayBuilder().setContent(text));
  const flags = ephemeral ? (MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral) : MessageFlags.IsComponentsV2;
  return {
    components: [container],
    flags
  };
}

// In-memory caches for instant response without database latency
const fixedAuraCache = new Map();
const fixedIqCache = new Map();
const fixedBestieCache = new Map();

function getBestiePairKey(id1, id2) {
  return [String(id1), String(id2)].sort().join('_');
}

async function updateActionRowInMessage(interaction, updatedRow) {
  const msg = interaction.message;
  const isV2 = msg?.flags?.has(MessageFlags.IsComponentsV2);
  const firstComp = msg?.components?.[0];
  if (isV2 && firstComp && firstComp.type === ComponentType.Container && Array.isArray(firstComp.components)) {
    const newContainer = new ContainerBuilder();
    let replacedRow = false;
    for (const child of firstComp.components) {
      if (child.type === ComponentType.TextDisplay) {
        newContainer.addTextDisplayComponents(new TextDisplayBuilder().setContent(child.content || ''));
      } else if (child.type === ComponentType.MediaGallery && Array.isArray(child.items)) {
        const gallery = new MediaGalleryBuilder();
        for (const it of child.items) {
          const url = it.media?.url || it.url;
          if (url) gallery.addItems(new MediaGalleryItemBuilder().setURL(url));
        }
        newContainer.addMediaGalleryComponents(gallery);
      } else if (child.type === ComponentType.Separator) {
        newContainer.addSeparatorComponents(new SeparatorBuilder());
      } else if (child.type === ComponentType.ActionRow) {
        if (!replacedRow) {
          newContainer.addActionRowComponents(updatedRow);
          replacedRow = true;
        }
      }
    }
    if (!replacedRow) {
      newContainer.addActionRowComponents(updatedRow);
    }
    await interaction.update({ components: [newContainer] }).catch(() => {});
  } else {
    await interaction.update({ components: [updatedRow] }).catch(() => {});
  }
}

/**
 * Total Weight = 120,000
 * - Transcendent (95.1 - 100.0): 1,000 / 120,000 = exactly 1 in 120 (0.833%)
 * - Divine (90.1 - 95.0):        1,500 / 120,000 = exactly 1 in 80  (1.250%)
 * - Supreme (80.1 - 90.0):       7,100 / 120,000 = 5.917%
 * - Ascendant (60.1 - 80.0):    18,000 / 120,000 = 15.000%
 * - Awakening (30.1 - 60.0):    50,400 / 120,000 = 42.000%
 * - Common (0.0 - 30.0):        42,000 / 120,000 = 35.000%
 * Sum = 120,000 (100.000%)
 */
const AURA_TIERS = [
  { min: 0.0,  max: 30.0,  weight: 42600, label: 'Common',      rarityMin: 35, rarityMax: 40 },
  { min: 30.1, max: 60.0,  weight: 45000, label: 'Awakening',   rarityMin: 41, rarityMax: 47 },
  { min: 60.1, max: 80.0,  weight: 10000, label: 'Ascendant',   rarityMin: 65, rarityMax: 75 },
  { min: 80.1, max: 90.0,  weight: 1800,  label: 'Supreme',     rarityMin: 81, rarityMax: 89 },
  { min: 90.1, max: 95.0,  weight: 400,   label: 'One Piece',   rarityMin: 91, rarityMax: 95 },
  { min: 95.1, max: 100.0, weight: 200,   label: 'Anirare Piece', rarityMin: 96, rarityMax: 100 }
];

const INSIGNIA_ROLE_ID = '1571078604354363412';

function getMemberLevelBoost(member) {
  if (!member || !member.roles || !member.roles.cache) {
    return { boostPercent: 0, levelRoleName: null };
  }

  const hasInsignia = member.roles.cache.has(INSIGNIA_ROLE_ID) ||
    member.roles.cache.some(r => {
      const name = (r.name || '').toLowerCase().trim();
      return name === 'insignia' || name.includes('insignia');
    });

  if (hasInsignia) {
    return { boostPercent: 5, levelRoleName: 'Insignia' };
  }

  return { boostPercent: 0, levelRoleName: null };
}

function rollAuraPercent(fixedScore = null, boostPercent = 0, boostRoleName = null) {
  if (typeof fixedScore === 'number' && !isNaN(fixedScore)) {
    const fixedClamped = Math.round(Math.max(0, Math.min(100, fixedScore)));
    let matchingTier = AURA_TIERS.find(t => fixedClamped >= Math.floor(t.min) && fixedClamped <= Math.ceil(t.max)) || AURA_TIERS[0];
    return {
      percent: fixedClamped,
      rarity: `${fixedClamped}% (${matchingTier.label})`,
      isFixed: true,
      boostPercent: 0,
      boostRoleName: null
    };
  }

  const clampedBoost = Math.max(0, Math.min(5, boostPercent));
  let tiers = AURA_TIERS;

  if (clampedBoost > 0) {
    // Option A: Shift weight away from Common and Awakening into higher tiers
    // Even at max boost (15%), high levels still roll low aura ~72% of the time
    const boostShift = clampedBoost * 1000;
    const commonLoss = Math.round(boostShift * 0.52);
    const awakeningLoss = boostShift - commonLoss;

    const ascendantGain = Math.round(boostShift * 0.70);
    const supremeGain = Math.round(boostShift * 0.20);
    const onePieceGain = Math.round(boostShift * 0.07);
    const anirareGain = boostShift - (ascendantGain + supremeGain + onePieceGain);

    tiers = [
      { min: 0.0,  max: 30.0,  weight: Math.max(10000, 42600 - commonLoss), label: 'Common' },
      { min: 30.1, max: 60.0,  weight: Math.max(10000, 45000 - awakeningLoss), label: 'Awakening' },
      { min: 60.1, max: 80.0,  weight: 10000 + ascendantGain, label: 'Ascendant' },
      { min: 80.1, max: 90.0,  weight: 1800 + supremeGain, label: 'Supreme' },
      { min: 90.1, max: 95.0,  weight: 400 + onePieceGain, label: 'One Piece' },
      { min: 95.1, max: 100.0, weight: 200 + anirareGain, label: 'Anirare Piece' }
    ];
  }

  const totalWeight = tiers.reduce((acc, t) => acc + t.weight, 0);
  let randomVal = Math.random() * totalWeight;

  for (const tier of tiers) {
    if (randomVal < tier.weight) {
      const raw = Math.random() * (tier.max - tier.min) + tier.min;
      const percent = Math.round(raw);
      const rarityText = `${percent}% (${tier.label})`;
      return { percent, rarity: rarityText, isFixed: false, boostPercent: clampedBoost, boostRoleName };
    }
    randomVal -= tier.weight;
  }

  const fallback = Math.round(Math.random() * 30);
  return { percent: fallback, rarity: `${fallback}% (Common)`, isFixed: false, boostPercent: clampedBoost, boostRoleName };
}

function buildAuraActionRow(authorId, score, isFixed) {
  const intScore = Math.round(score);
  if (isFixed) {
    const lockBtn = new ButtonBuilder()
      .setCustomId(`aura_status_${authorId}`)
      .setLabel(`Locked at ${intScore}%`)
      .setEmoji('🔒')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(true);

    const removeBtn = new ButtonBuilder()
      .setCustomId(`aura_remove_${authorId}`)
      .setLabel('Remove / Roll Random')
      .setEmoji('❌')
      .setStyle(ButtonStyle.Danger);

    return new ActionRowBuilder().addComponents(lockBtn, removeBtn);
  } else {
    const fixBtn = new ButtonBuilder()
      .setCustomId(`aura_fix_${authorId}_${intScore}`)
      .setLabel('Fix Aura')
      .setStyle(ButtonStyle.Success);

    return new ActionRowBuilder().addComponents(fixBtn);
  }
}

function buildIqActionRow(authorId, tierIndex, score, isFixed) {
  const intScore = Math.round(score);
  if (isFixed) {
    const lockBtn = new ButtonBuilder()
      .setCustomId(`iq_status_${authorId}`)
      .setLabel(`Locked at ${intScore}%`)
      .setEmoji('🔒')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(true);

    const removeBtn = new ButtonBuilder()
      .setCustomId(`iq_remove_${authorId}`)
      .setLabel('Remove / Roll Random')
      .setEmoji('❌')
      .setStyle(ButtonStyle.Danger);

    return new ActionRowBuilder().addComponents(lockBtn, removeBtn);
  } else {
    const fixBtn = new ButtonBuilder()
      .setCustomId(`iq_fix_${authorId}_${tierIndex}_${intScore}`)
      .setLabel('Fix IQ')
      .setStyle(ButtonStyle.Success);

    return new ActionRowBuilder().addComponents(fixBtn);
  }
}

function buildBestieActionRow(authorId, targetId, score, isFixed) {
  const intScore = Math.round(score);
  if (isFixed) {
    const lockBtn = new ButtonBuilder()
      .setCustomId(`bestie_status_${authorId}_${targetId}`)
      .setLabel(`Locked at ${intScore}%`)
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(true);

    const removeBtn = new ButtonBuilder()
      .setCustomId(`bestie_remove_${authorId}_${targetId}`)
      .setLabel('Remove / Roll Random')
      .setStyle(ButtonStyle.Danger);

    return new ActionRowBuilder().addComponents(lockBtn, removeBtn);
  } else {
    const fixBtn = new ButtonBuilder()
      .setCustomId(`bestie_fix_${authorId}_${targetId}_${intScore}`)
      .setLabel('Fix Bestie')
      .setStyle(ButtonStyle.Success);

    return new ActionRowBuilder().addComponents(fixBtn);
  }
}

async function loadFixedBestie(db, id1, id2) {
  const pairKey = getBestiePairKey(id1, id2);
  if (fixedBestieCache.has(pairKey)) return fixedBestieCache.get(pairKey);
  if (!db) return null;
  try {
    const doc = await db.collection('user_fixed_besties').doc(pairKey).get();
    if (doc.exists) {
      const score = doc.data()?.fixedBestie;
      if (typeof score === 'number') {
        fixedBestieCache.set(pairKey, score);
        return score;
      }
    }
  } catch (err) {}
  return null;
}

async function loadUserFixedStats(db, userId) {
  if (!db || !userId) return { fixedAura: null, fixedIq: null };
  try {
    const doc = await db.collection('user_fixed_stats').doc(userId).get();
    if (doc.exists) {
      const data = doc.data();
      if (typeof data.fixedAura === 'number') fixedAuraCache.set(userId, data.fixedAura);
      if (data.fixedIq) fixedIqCache.set(userId, data.fixedIq);
      return data;
    }
  } catch (err) {
    console.error("Error loading fixed stats from DB:", err);
  }
  return { fixedAura: fixedAuraCache.get(userId) || null, fixedIq: fixedIqCache.get(userId) || null };
}

async function handleFixedStatsButton(interaction, db) {
  const customId = interaction.customId;
  const userId = interaction.user.id;

  if (customId.startsWith('aura_fix_')) {
    const parts = customId.split('_');
    const targetUserId = parts[2];
    const score = Math.round(parseFloat(parts[3]));

    if (userId !== targetUserId) {
      const msg = `<@${userId}> • You can't touch <@${targetUserId}>'s aura!`;
      await interaction.reply(buildContainerPayload(msg, false)).catch(() => {});
      setTimeout(() => interaction.deleteReply().catch(() => {}), 5000);
      return;
    }

    fixedAuraCache.set(userId, score);
    if (db) {
      await db.collection('user_fixed_stats').doc(userId).set({
        fixedAura: score,
        updatedAt: new Date()
      }, { merge: true }).catch(err => console.error("Error saving fixed aura:", err));
    }

    const updatedRow = buildAuraActionRow(userId, score, true);
    await updateActionRowInMessage(interaction, updatedRow);
    await interaction.followUp({ content: `📌 Your Aura has been permanently fixed at **${score}%**! Next time you run \`<aura\`, this score will always appear!`, ephemeral: true }).catch(() => {});
    return true;
  }

  if (customId.startsWith('aura_remove_')) {
    const targetUserId = customId.replace('aura_remove_', '');
    if (userId !== targetUserId) {
      const msg = `<@${userId}> • You can't touch <@${targetUserId}>'s aura!`;
      await interaction.reply(buildContainerPayload(msg, false)).catch(() => {});
      setTimeout(() => interaction.deleteReply().catch(() => {}), 5000);
      return;
    }

    fixedAuraCache.delete(userId);
    if (db) {
      await db.collection('user_fixed_stats').doc(userId).update({
        fixedAura: null
      }).catch(err => console.error("Error removing fixed aura:", err));
    }

    const disabledBtn = new ButtonBuilder()
      .setCustomId(`aura_removed_${userId}`)
      .setLabel('Fixed Aura Removed')
      .setEmoji('🔄')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(true);

    const updatedRow = new ActionRowBuilder().addComponents(disabledBtn);
    await updateActionRowInMessage(interaction, updatedRow);
    await interaction.followUp({ content: "🔄 Your fixed Aura has been removed! Next time you run `<aura`, you will roll random scores again!", ephemeral: true }).catch(() => {});
    return true;
  }

  if (customId.startsWith('iq_fix_')) {
    const parts = customId.split('_');
    const targetUserId = parts[2];
    const tierIndex = parseInt(parts[3], 10);
    const score = Math.round(parseFloat(parts[4]));

    if (userId !== targetUserId) {
      const msg = `<@${userId}> • You can't touch <@${targetUserId}>'s IQ!`;
      await interaction.reply(buildContainerPayload(msg, false)).catch(() => {});
      setTimeout(() => interaction.deleteReply().catch(() => {}), 5000);
      return;
    }

    const iqData = { tierIndex, score };
    fixedIqCache.set(userId, iqData);
    if (db) {
      await db.collection('user_fixed_stats').doc(userId).set({
        fixedIq: iqData,
        updatedAt: new Date()
      }, { merge: true }).catch(err => console.error("Error saving fixed iq:", err));
    }

    const updatedRow = buildIqActionRow(userId, tierIndex, score, true);
    await updateActionRowInMessage(interaction, updatedRow);
    await interaction.followUp({ content: `📌 Your IQ has been permanently fixed at **${score}%**! Next time you run \`<iq\`, this character and score will always appear!`, ephemeral: true }).catch(() => {});
    return true;
  }

  if (customId.startsWith('iq_remove_')) {
    const targetUserId = customId.replace('iq_remove_', '');
    if (userId !== targetUserId) {
      const msg = `<@${userId}> • You can't touch <@${targetUserId}>'s IQ!`;
      await interaction.reply(buildContainerPayload(msg, false)).catch(() => {});
      setTimeout(() => interaction.deleteReply().catch(() => {}), 5000);
      return;
    }

    fixedIqCache.delete(userId);
    if (db) {
      await db.collection('user_fixed_stats').doc(userId).update({
        fixedIq: null
      }).catch(err => console.error("Error removing fixed iq:", err));
    }

    const disabledBtn = new ButtonBuilder()
      .setCustomId(`iq_removed_${userId}`)
      .setLabel('Fixed IQ Removed')
      .setEmoji('🔄')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(true);

    const updatedRow = new ActionRowBuilder().addComponents(disabledBtn);
    await updateActionRowInMessage(interaction, updatedRow);
    await interaction.followUp({ content: "🔄 Your fixed IQ has been removed! Next time you run `<iq`, you will roll random scores again!", ephemeral: true }).catch(() => {});
    return true;
  }

  if (customId.startsWith('bestie_fix_')) {
    const parts = customId.split('_');
    const authorId = parts[2];
    const targetId = parts[3];
    const score = Math.round(parseFloat(parts[4]));

    if (userId !== authorId && userId !== targetId) {
      await interaction.reply(buildContainerPayload(`<@${userId}> • Only the users in this Bestie card can fix it!`, true)).catch(() => {});
      return true;
    }

    const pairKey = getBestiePairKey(authorId, targetId);
    fixedBestieCache.set(pairKey, score);
    if (db) {
      await db.collection('user_fixed_besties').doc(pairKey).set({
        fixedBestie: score,
        users: [authorId, targetId],
        updatedAt: new Date()
      }, { merge: true }).catch(err => console.error("Error saving fixed bestie:", err));
    }

    const updatedRow = buildBestieActionRow(authorId, targetId, score, true);
    await updateActionRowInMessage(interaction, updatedRow);
    await interaction.followUp({ content: `Your Bestie score has been fixed at **${score}%**!`, ephemeral: true }).catch(() => {});
    return true;
  }

  if (customId.startsWith('bestie_remove_')) {
    const parts = customId.split('_');
    const authorId = parts[2];
    const targetId = parts[3];

    if (userId !== authorId && userId !== targetId) {
      await interaction.reply(buildContainerPayload(`<@${userId}> • Only the users in this Bestie card can remove it!`, true)).catch(() => {});
      return true;
    }

    const pairKey = getBestiePairKey(authorId, targetId);
    fixedBestieCache.delete(pairKey);
    if (db) {
      await db.collection('user_fixed_besties').doc(pairKey).delete().catch(() => {});
    }

    const disabledBtn = new ButtonBuilder()
      .setCustomId(`bestie_removed_${authorId}_${targetId}`)
      .setLabel('Fixed Bestie Removed')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(true);

    const updatedRow = new ActionRowBuilder().addComponents(disabledBtn);
    await updateActionRowInMessage(interaction, updatedRow);
    await interaction.followUp({ content: "Your fixed Bestie score has been removed! Next time you run `<bestie`, it will roll randomly again.", ephemeral: true }).catch(() => {});
    return true;
  }

  return false;
}

async function resetFixedAura(db, targetUserId = null) {
  if (targetUserId) {
    fixedAuraCache.delete(targetUserId);
    if (db) {
      await db.collection('user_fixed_stats').doc(targetUserId).update({
        fixedAura: null
      }).catch(() => {});
    }
  } else {
    fixedAuraCache.clear();
    if (db) {
      try {
        const snapshot = await db.collection('user_fixed_stats').get();
        if (!snapshot.empty) {
          const batch = db.batch();
          snapshot.docs.forEach(doc => {
            batch.set(doc.ref, { fixedAura: null }, { merge: true });
          });
          await batch.commit();
          console.log(`[FixedStats] Successfully reset all fixed aura in Firestore.`);
        }
      } catch (err) {
        console.error("[FixedStats] Error resetting all fixed aura in Firestore:", err);
      }
    }
  }
}

async function resetFixedIq(db, targetUserId = null) {
  if (targetUserId) {
    fixedIqCache.delete(targetUserId);
    if (db) {
      await db.collection('user_fixed_stats').doc(targetUserId).update({
        fixedIq: null
      }).catch(() => {});
    }
  } else {
    fixedIqCache.clear();
    if (db) {
      try {
        const snapshot = await db.collection('user_fixed_stats').get();
        if (!snapshot.empty) {
          const batch = db.batch();
          snapshot.docs.forEach(doc => {
            batch.set(doc.ref, { fixedIq: null }, { merge: true });
          });
          await batch.commit();
          console.log(`[FixedStats] Successfully reset all fixed iq in Firestore.`);
        }
      } catch (err) {
        console.error("[FixedStats] Error resetting all fixed iq in Firestore:", err);
      }
    }
  }
}

async function resetAllFixedStats(db) {
  fixedAuraCache.clear();
  fixedIqCache.clear();

  if (db) {
    try {
      const snapshot = await db.collection('user_fixed_stats').get();
      if (!snapshot.empty) {
        const batch = db.batch();
        snapshot.docs.forEach(doc => {
          batch.delete(doc.ref);
        });
        await batch.commit();
        console.log(`[FixedStats] Successfully wiped ${snapshot.size} records from Firestore.`);
      }
    } catch (err) {
      console.error("[FixedStats] Error wiping user_fixed_stats in Firestore:", err);
    }
  }
}

module.exports = {
  AURA_TIERS,
  getMemberLevelBoost,
  rollAuraPercent,
  buildAuraActionRow,
  buildIqActionRow,
  buildBestieActionRow,
  loadFixedBestie,
  loadUserFixedStats,
  handleFixedStatsButton,
  resetFixedAura,
  resetFixedIq,
  resetAllFixedStats,
  fixedAuraCache,
  fixedIqCache
};
