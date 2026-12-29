const {
  ChannelType,
  PermissionFlagsBits,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  ContainerBuilder,
  TextDisplayBuilder,
  SeparatorBuilder,
  MessageFlags
} = require('discord.js');

const MASTER_USER_ID = '1013822181379162142';
const PRIVATE_VC_CATEGORY_ID = '1517882822126338049';
const NITRO_VC_HUB_ID = '1579390305147555851';

// Live for all Nitro / Server Boosters
let PRIVATE_VC_TEST_MODE = false;

// Map<channelId, { ownerId, guildId, mode: 'private'|'public', hidden: boolean, muteAll: boolean, status: string, permittedIds: string[], blockedIds: string[], ownerLeaveTimer: any }>
const activePrivateVcs = new Map();
// Map<ownerId, channelId>
const ownerToVcId = new Map();
// Map<`${channelId}_${userId}`, timestamp> to prevent join-request spam
const joinRequestCooldowns = new Map();
// Channels we looked up that aren't private VCs, so we don't read the database on every voice event
const normalVcIds = new Set();
// Members server-muted by "Mute All", so they can be unmuted once they're elsewhere
const mutedByVc = new Set();

async function savePrivateVcState(channelId, state, db) {
  if (!db || !state) return;
  try {
    await db.collection('aiko_private_vcs').doc(channelId).set({
      ownerId: state.ownerId,
      guildId: state.guildId,
      mode: state.mode,
      hidden: Boolean(state.hidden),
      muteAll: Boolean(state.muteAll),
      status: state.status || '',
      permittedIds: Array.isArray(state.permittedIds) ? state.permittedIds : [state.ownerId],
      blockedIds: Array.isArray(state.blockedIds) ? state.blockedIds : [],
      createdAt: state.createdAt || Date.now()
    }, { merge: true });
  } catch (err) {}
}

async function deletePrivateVcState(channelId, db) {
  if (!db) return;
  try {
    await db.collection('aiko_private_vcs').doc(channelId).delete();
  } catch (err) {}
}

async function getPrivateVcState(channelId, db) {
  if (activePrivateVcs.has(channelId)) return activePrivateVcs.get(channelId);
  if (!db || normalVcIds.has(channelId)) return null;
  try {
    const doc = await db.collection('aiko_private_vcs').doc(channelId).get();
    if (!doc.exists) {
      normalVcIds.add(channelId);
    } else {
      const data = doc.data();
      const state = {
        ...data,
        permittedIds: Array.isArray(data.permittedIds) ? data.permittedIds : [data.ownerId],
        blockedIds: Array.isArray(data.blockedIds) ? data.blockedIds : [],
        ownerLeaveTimer: null
      };
      activePrivateVcs.set(channelId, state);
      ownerToVcId.set(state.ownerId, channelId);
      return state;
    }
  } catch (err) {}
  return null;
}

function buildContainer({ title, description, footer, components = [], ephemeral = false }) {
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

const STAFF_BOOSTER_PERK_ROLE_IDS = new Set([
  '1517887565431046267', // Shogun
  '1517888043573317672', // Community Admin
  '1542798540676276224', // Supervisor
  '1521217765833179378', // Senior Moderator
  '1560683368172093464'  // Moderator
]);

function isModOrHigher(member) {
  if (!member) return false;
  if (member.permissions?.has(PermissionFlagsBits.Administrator)) return true;
  if (!member.roles?.cache) return false;
  return member.roles.cache.some(r => {
    if (STAFF_BOOSTER_PERK_ROLE_IDS.has(r.id)) return true;
    const n = (r.name || '').toLowerCase().trim();
    if (n.includes('junior') || n.includes('jr')) return false;
    return n === 'shogun' || n === 'community admin' || n === 'community admins' ||
           n === 'supervisor' || n === 'senior moderator' || n === 'sr moderator' ||
           n === 'sr. moderator' || n === 'senior mod' || n === 'moderator' || n === 'mod';
  });
}

function isNitroBooster(member) {
  if (!member) return false;
  if (member.premiumSince) return true;
  if (member.roles?.cache) {
    return member.roles.cache.some(r => {
      if (r.tags?.premiumSubscriberRole) return true;
      const n = (r.name || '').toLowerCase();
      return n.includes('server booster') || n.includes('nitro booster') || n === 'booster';
    });
  }
  return false;
}

function canUsePrivateVc(member) {
  if (!member) return false;
  if (PRIVATE_VC_TEST_MODE) {
    return member.id === MASTER_USER_ID;
  }
  return member.id === MASTER_USER_ID || isNitroBooster(member) || isModOrHigher(member);
}

function buildControlPanel(channelId, state) {
  const isPrivate = state.mode === 'private';

  const row1 = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`pvc_public_${channelId}`)
      .setLabel('Public')
      .setStyle(!isPrivate ? ButtonStyle.Success : ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`pvc_private_${channelId}`)
      .setLabel('Private')
      .setStyle(isPrivate ? ButtonStyle.Primary : ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`pvc_muteall_${channelId}`)
      .setLabel(state.muteAll ? 'Unmute All' : 'Mute All')
      .setStyle(state.muteAll ? ButtonStyle.Success : ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`pvc_status_${channelId}`)
      .setLabel('Set Status')
      .setStyle(ButtonStyle.Secondary)
  );

  const row2 = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`pvc_rename_${channelId}`)
      .setLabel('Rename')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`pvc_limit_${channelId}`)
      .setLabel('Set Limit')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`pvc_permit_${channelId}`)
      .setLabel('Permit User')
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(`pvc_block_${channelId}`)
      .setLabel('Kick / Block')
      .setStyle(ButtonStyle.Danger)
  );

  const row3 = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`pvc_transfer_${channelId}`)
      .setLabel('Transfer')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`pvc_delete_${channelId}`)
      .setLabel('Delete VC')
      .setStyle(ButtonStyle.Danger)
  );

  const statusLine = state.status ? `\nStatus: **${state.status}**` : '';

  return buildContainer({
    title: 'Private VC Controls',
    description:
      `Owner: <@${state.ownerId}>\n` +
      `Mode: **${isPrivate ? 'Private' : 'Public'}** | Chill: **${state.muteAll ? 'Muted All' : 'Open'}**${statusLine}\n\n` +
      `When **Private**, clicking this VC (or running \`<joinvc @you\`) sends an Allow/Deny join request here.\n` +
      `Type \`<buttonvc\` inside this VC chat anytime to bring this panel back to the bottom. Deletes 10s after owner leaves.`,
    footer: 'AniPedia Nitro Private VC',
    components: [row1, row2, row3]
  });
}

function extractUserId(raw) {
  if (!raw) return null;
  const match = raw.match(/\d{15,22}/);
  return match ? match[0] : null;
}

async function setVcMute(member, muted) {
  // already muted by staff, so it isn't ours to undo later
  if (muted && member.voice.serverMute) return;
  try {
    await member.voice.setMute(muted, 'Private VC Mute-All');
    if (muted) mutedByVc.add(member.id);
    else mutedByVc.delete(member.id);
  } catch (err) {}
}

function clearOwnerLeaveTimer(state) {
  if (state && state.ownerLeaveTimer) {
    clearTimeout(state.ownerLeaveTimer);
    state.ownerLeaveTimer = null;
  }
}

async function createPrivateVcForMember(guild, member, customName = '', db = null) {
  const ownerId = member.id;
  const vcName = (customName || '').trim().slice(0, 60) || `${member.displayName}'s VC`;
  const parentCategory = guild.channels.cache.get(PRIVATE_VC_CATEGORY_ID) || null;

  const newVc = await guild.channels.create({
    name: vcName,
    type: ChannelType.GuildVoice,
    parent: parentCategory ? parentCategory.id : undefined,
    position: 0,
    permissionOverwrites: [
      {
        id: guild.id,
        allow: [
          PermissionFlagsBits.ViewChannel,
          PermissionFlagsBits.Connect,
          PermissionFlagsBits.Speak,
          PermissionFlagsBits.UseVAD,
          PermissionFlagsBits.Stream,
          PermissionFlagsBits.UseExternalEmojis
        ],
        deny: [
          PermissionFlagsBits.SendMessages,
          PermissionFlagsBits.ReadMessageHistory
        ]
      },
      {
        id: ownerId,
        allow: [
          PermissionFlagsBits.ViewChannel,
          PermissionFlagsBits.Connect,
          PermissionFlagsBits.Speak,
          PermissionFlagsBits.UseVAD,
          PermissionFlagsBits.Stream,
          PermissionFlagsBits.SendMessages,
          PermissionFlagsBits.ReadMessageHistory,
          PermissionFlagsBits.PrioritySpeaker,
          PermissionFlagsBits.ManageChannels,
          PermissionFlagsBits.MoveMembers,
          PermissionFlagsBits.MuteMembers,
          PermissionFlagsBits.DeafenMembers
        ]
      }
    ],
    reason: `Private Nitro VC created by ${member.user.tag}`
  });

  const state = {
    ownerId,
    guildId: guild.id,
    mode: 'private',
    hidden: false,
    muteAll: false,
    status: '',
    permittedIds: [ownerId],
    blockedIds: [],
    createdAt: Date.now(),
    ownerLeaveTimer: null
  };
  activePrivateVcs.set(newVc.id, state);
  normalVcIds.delete(newVc.id);
  ownerToVcId.set(ownerId, newVc.id);
  await savePrivateVcState(newVc.id, state, db);

  // Move creator into the new VC if connected to any voice channel
  let moved = false;
  if (member.voice?.channel) {
    try {
      await member.voice.setChannel(newVc);
      moved = true;
    } catch (err) {}
  }

  // Post control panel inside the VC's text chat
  const panelPayload = buildControlPanel(newVc.id, state);
  await newVc.send(panelPayload).catch(() => {});

  // If creator wasn't in a VC yet, delete after 30s if they never join
  if (!moved) {
    state.ownerLeaveTimer = setTimeout(async () => {
      try {
        const s = activePrivateVcs.get(newVc.id);
        if (!s) return;
        const ch = guild.channels.cache.get(newVc.id);
        if (!ch) {
          activePrivateVcs.delete(newVc.id);
          ownerToVcId.delete(s.ownerId);
          await deletePrivateVcState(newVc.id, db);
          return;
        }
        if (ch.members.has(s.ownerId)) {
          s.ownerLeaveTimer = null;
          return;
        }
        activePrivateVcs.delete(newVc.id);
        ownerToVcId.delete(s.ownerId);
        await deletePrivateVcState(newVc.id, db);
        await ch.delete('Private VC owner did not join within 30 seconds').catch(() => {});
      } catch (err) {
        console.error('[PrivateVC] Unjoined timeout delete error:', err.message);
      }
    }, 30 * 1000);
  }

  return { newVc, state, moved };
}

async function handlePrivateVcCommand(message, sendContainer, db = null) {
  if (!message || !message.guild || message.author.bot) return false;

  const trimmed = (message.content || '').trim();
  const clean = trimmed.replace(/^[<-]/, '').trim();
  const parts = clean.split(/\s+/);
  const cmd = (parts[0] || '').toLowerCase();

  if (cmd !== 'privatevc' && cmd !== 'joinvc' && cmd !== 'buttonvc' && cmd !== 'transfer') return false;

  const guild = message.guild;

  // <transfer @user — ONLY works inside an active private VC's own text chat
  if (cmd === 'transfer') {
    const state = await getPrivateVcState(message.channel.id, db);
    if (!state) return false; // Let coin transfer handle it outside private VCs

    if (message.author.id !== state.ownerId && message.author.id !== MASTER_USER_ID) {
      await sendContainer(message, 'Only the owner of this private voice channel can transfer ownership.');
      return true;
    }

    const targetMember = message.mentions.members.first();
    const targetId = targetMember ? targetMember.id : await resolveTargetUserId(guild, parts[1]);
    if (!targetId) {
      await sendContainer(message, 'Usage: `<transfer @user`');
      return true;
    }
    if (targetId === state.ownerId) {
      await sendContainer(message, 'That user is already the owner of this voice channel.');
      return true;
    }
    const newOwnerMember = guild.members.cache.get(targetId) || await guild.members.fetch(targetId).catch(() => null);
    if (!newOwnerMember || newOwnerMember.user.bot) {
      await sendContainer(message, 'Could not find that member in this server.');
      return true;
    }

    const oldOwnerId = state.ownerId;
    clearOwnerLeaveTimer(state);
    ownerToVcId.delete(oldOwnerId);
    state.ownerId = targetId;
    if (!state.permittedIds.includes(targetId)) state.permittedIds.push(targetId);
    ownerToVcId.set(targetId, message.channel.id);
    await savePrivateVcState(message.channel.id, state, db);

    await message.channel.permissionOverwrites.edit(targetId, {
      ViewChannel: true,
      Connect: true,
      Speak: true,
      UseVAD: true,
      Stream: true,
      SendMessages: true,
      ReadMessageHistory: true,
      PrioritySpeaker: true,
      ManageChannels: true,
      MoveMembers: true,
      MuteMembers: true,
      DeafenMembers: true
    }).catch(() => {});

    await message.channel.permissionOverwrites.edit(oldOwnerId, {
      ManageChannels: null,
      MoveMembers: null,
      MuteMembers: null,
      DeafenMembers: null
    }).catch(() => {});

    await sendContainer(message, `Ownership transferred to <@${targetId}>.`);
    await message.channel.send(buildControlPanel(message.channel.id, state)).catch(() => {});
    return true;
  }

  // <buttonvc — ONLY works inside an active private VC's own text chat
  if (cmd === 'buttonvc') {
    const state = await getPrivateVcState(message.channel.id, db);
    if (!state) return true; // Silently ignore outside private VCs

    if (message.author.id !== state.ownerId && message.author.id !== MASTER_USER_ID) {
      await sendContainer(message, 'Only the owner of this private voice channel can use `<buttonvc`.');
      return true;
    }

    await message.channel.send(buildControlPanel(message.channel.id, state)).catch(() => {});
    return true;
  }

  // <joinvc @owner — send join request to owner inside their Private VC chat
  if (cmd === 'joinvc') {
    const targetMember = message.mentions.members.first();
    const targetOwnerId = targetMember ? targetMember.id : extractUserId(parts[1]);
    if (!targetOwnerId) {
      await sendContainer(message, 'Usage: `<joinvc @owner`.');
      return true;
    }

    const vcId = ownerToVcId.get(targetOwnerId);
    const state = vcId ? activePrivateVcs.get(vcId) : null;
    const vcChannel = vcId ? guild.channels.cache.get(vcId) : null;

    if (!state || !vcChannel) {
      await sendContainer(message, `<@${targetOwnerId}> does not have an active private voice channel right now.`);
      return true;
    }

    if (message.author.id === state.ownerId) {
      await sendContainer(message, `You are already the owner of <#${vcId}>.`);
      return true;
    }

    if (state.mode === 'public') {
      await sendContainer(message, `<#${vcId}> is currently **Public**. You can join directly.`);
      return true;
    }

    const cdKey = `${vcId}_${message.author.id}`;
    const lastReq = joinRequestCooldowns.get(cdKey) || 0;
    if (Date.now() - lastReq < 30 * 1000) {
      await sendContainer(message, 'Please wait 30 seconds before sending another join request.');
      return true;
    }
    joinRequestCooldowns.set(cdKey, Date.now());

    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`pvc_req_allow_${vcId}_${message.author.id}`)
        .setLabel('Allow')
        .setStyle(ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId(`pvc_req_deny_${vcId}_${message.author.id}`)
        .setLabel('Deny')
        .setStyle(ButtonStyle.Danger)
    );

    const reqPayload = buildContainer({
      title: 'Join Request',
      description: `<@${state.ownerId}> — <@${message.author.id}> wants to join your private voice channel.`,
      footer: 'AniPedia Nitro Private VC',
      components: [row]
    });

    await vcChannel.send(reqPayload).catch(() => {});
    await sendContainer(message, `Your request to join <#${vcId}> has been sent to <@${state.ownerId}>.`);
    return true;
  }

  // Access check: testing mode (Master only) or Nitro Booster
  if (!canUsePrivateVc(message.member)) {
    await sendContainer(message, 'Sorry, this feature is not available for every member.');
    return true;
  }

  const ownerId = message.author.id;

  // Check if owner already has an active private VC
  const existingId = ownerToVcId.get(ownerId);
  if (existingId) {
    const existingCh = guild.channels.cache.get(existingId);
    if (existingCh) {
      await sendContainer(message, `You already have an active private voice channel: <#${existingId}>.`);
      return true;
    } else {
      ownerToVcId.delete(ownerId);
      activePrivateVcs.delete(existingId);
    }
  }

  const customName = parts.slice(1).join(' ').trim().slice(0, 60);

  try {
    const { newVc, moved } = await createPrivateVcForMember(guild, message.member, customName, db);
    const moveNote = moved
      ? `You have been moved into <#${newVc.id}>.`
      : `Join <#${newVc.id}> now *(tip: join any VC or <#${NITRO_VC_HUB_ID}> before running \`<privatevc\` to be moved automatically)*.`;
    await sendContainer(
      message,
      `Your private voice channel has been created: <#${newVc.id}>.\n${moveNote}\nIt will delete 10 seconds after you leave (unless you transfer ownership).`
    );
  } catch (err) {
    console.error('[PrivateVC] Failed to create VC:', err);
    await sendContainer(message, `Could not create private voice channel: ${err.message}`);
  }

  return true;
}

async function handlePrivateVcButton(interaction, db = null) {
  const id = interaction.customId || '';
  if (!id.startsWith('pvc_')) return false;

  const parts = id.split('_');
  const action = parts[1];

  // Join Request Allow / Deny buttons: pvc_req_allow_<channelId>_<requesterId>
  if (action === 'req') {
    const decision = parts[2]; // 'allow' | 'deny'
    const channelId = parts[3];
    const requesterId = parts[4];

    const state = await getPrivateVcState(channelId, db);
    const channel = interaction.guild?.channels.cache.get(channelId);

    if (!state || !channel) {
      await interaction.reply(buildContainer({
        description: 'This private voice channel is no longer active.',
        ephemeral: true
      }));
      return true;
    }

    if (interaction.user.id !== state.ownerId && interaction.user.id !== MASTER_USER_ID) {
      await interaction.reply(buildContainer({
        description: 'Only the owner of this private voice channel can respond to join requests.',
        ephemeral: true
      }));
      return true;
    }

    if (decision === 'allow') {
      if (!state.permittedIds.includes(requesterId)) state.permittedIds.push(requesterId);
      state.blockedIds = (state.blockedIds || []).filter(x => x !== requesterId);
      await savePrivateVcState(channelId, state, db);

      await channel.permissionOverwrites.edit(requesterId, {
        ViewChannel: true,
        Connect: true,
        Speak: true,
        UseVAD: true,
        Stream: true
      }).catch(() => {});

      const reqMember = interaction.guild.members.cache.get(requesterId);
      if (reqMember && reqMember.voice?.channel && reqMember.voice.channel.id !== channelId) {
        await reqMember.voice.setChannel(channel).catch(() => {});
      }

      await interaction.update(buildContainer({
        title: 'Join Request Approved',
        description: `<@${state.ownerId}> allowed <@${requesterId}> to join.`,
        footer: 'AniPedia Nitro Private VC'
      }));
    } else {
      await interaction.update(buildContainer({
        title: 'Join Request Denied',
        description: `<@${state.ownerId}> denied <@${requesterId}>'s request to join.`,
        footer: 'AniPedia Nitro Private VC'
      }));
    }
    return true;
  }

  const channelId = parts[2];

  const state = await getPrivateVcState(channelId, db);
  const channel = interaction.guild?.channels.cache.get(channelId);

  if (!state || !channel) {
    await interaction.reply(buildContainer({
      description: 'This private voice channel is no longer active.',
      ephemeral: true
    }));
    return true;
  }

  if (interaction.user.id !== state.ownerId && interaction.user.id !== MASTER_USER_ID) {
    await interaction.reply(buildContainer({
      description: 'Only the owner of this private voice channel can use these controls.',
      ephemeral: true
    }));
    return true;
  }

  if (action === 'public') {
    state.mode = 'public';
    await savePrivateVcState(channelId, state, db);
    await channel.permissionOverwrites.edit(interaction.guild.id, {
      Connect: true
    }).catch(() => {});
    await interaction.update(buildControlPanel(channelId, state));
    return true;
  }

  if (action === 'private') {
    state.mode = 'private';
    await savePrivateVcState(channelId, state, db);
    await channel.permissionOverwrites.edit(interaction.guild.id, {
      Connect: true
    }).catch(() => {});
    await interaction.update(buildControlPanel(channelId, state));
    return true;
  }

  if (action === 'hide') {
    state.hidden = !state.hidden;
    await channel.permissionOverwrites.edit(interaction.guild.id, {
      ViewChannel: !state.hidden
    }).catch(() => {});
    await interaction.update(buildControlPanel(channelId, state));
    await savePrivateVcState(channelId, state, db);
    return true;
  }

  if (action === 'muteall') {
    state.muteAll = !state.muteAll;
    for (const m of channel.members.values()) {
      if (m.user.bot || m.id === state.ownerId) continue;
      await setVcMute(m, state.muteAll);
    }
    await interaction.update(buildControlPanel(channelId, state));
    await savePrivateVcState(channelId, state, db);
    return true;
  }

  if (action === 'status') {
    const modal = new ModalBuilder()
      .setCustomId(`pvc_modal_status_${channelId}`)
      .setTitle('Set VC Status / Topic')
      .addComponents(
        new ActionRowBuilder().addComponents(
          new TextInputBuilder()
            .setCustomId('vc_status')
            .setLabel('Custom Status (leave empty to clear)')
            .setStyle(TextInputStyle.Short)
            .setMaxLength(100)
            .setRequired(false)
        )
      );
    await interaction.showModal(modal);
    return true;
  }

  if (action === 'transfer') {
    await interaction.reply(buildContainer({
      description: 'Use `<transfer @user` in this VC chat to transfer ownership.'
    }));
    return true;
  }

  if (action === 'delete') {
    clearOwnerLeaveTimer(state);
    activePrivateVcs.delete(channelId);
    ownerToVcId.delete(state.ownerId);
    await interaction.reply(buildContainer({
      description: 'Deleting private voice channel.',
      ephemeral: true
    })).catch(() => {});
    await deletePrivateVcState(channelId, db);
    await channel.delete('Private VC deleted by owner').catch(() => {});
    return true;
  }

  if (action === 'rename') {
    const modal = new ModalBuilder()
      .setCustomId(`pvc_modal_rename_${channelId}`)
      .setTitle('Rename Private VC')
      .addComponents(
        new ActionRowBuilder().addComponents(
          new TextInputBuilder()
            .setCustomId('vc_name')
            .setLabel('New Voice Channel Name')
            .setStyle(TextInputStyle.Short)
            .setMinLength(2)
            .setMaxLength(60)
            .setRequired(true)
        )
      );
    await interaction.showModal(modal);
    return true;
  }

  if (action === 'limit') {
    const modal = new ModalBuilder()
      .setCustomId(`pvc_modal_limit_${channelId}`)
      .setTitle('Set User Limit')
      .addComponents(
        new ActionRowBuilder().addComponents(
          new TextInputBuilder()
            .setCustomId('vc_limit')
            .setLabel('User Limit (0 for unlimited, 1-99)')
            .setStyle(TextInputStyle.Short)
            .setMinLength(1)
            .setMaxLength(2)
            .setRequired(true)
        )
      );
    await interaction.showModal(modal);
    return true;
  }

  if (action === 'permit' || action === 'block') {
    const modal = new ModalBuilder()
      .setCustomId(`pvc_modal_${action}_${channelId}`)
      .setTitle(action === 'permit' ? 'Permit User' : 'Kick / Block User')
      .addComponents(
        new ActionRowBuilder().addComponents(
          new TextInputBuilder()
            .setCustomId('target_user')
            .setLabel('User ID or @mention')
            .setStyle(TextInputStyle.Short)
            .setMinLength(2)
            .setMaxLength(32)
            .setRequired(true)
        )
      );
    await interaction.showModal(modal);
    return true;
  }

  return false;
}

async function resolveTargetUserId(guild, rawInput) {
  if (!rawInput) return null;
  const idMatch = rawInput.match(/\d{15,22}/);
  if (idMatch) return idMatch[0];
  const clean = rawInput.replace(/^@/, '').trim().toLowerCase();
  if (!clean) return null;
  const found = guild.members.cache.find(m =>
    (m.user.username && m.user.username.toLowerCase() === clean) ||
    (m.displayName && m.displayName.toLowerCase() === clean)
  );
  if (found) return found.id;
  try {
    const fetched = await guild.members.fetch({ query: clean, limit: 1 });
    return fetched.first()?.id || null;
  } catch (err) {
    return null;
  }
}

async function handlePrivateVcModal(interaction, db = null) {
  const id = interaction.customId || '';
  if (!id.startsWith('pvc_modal_')) return false;

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const parts = id.split('_');
  const action = parts[2];
  const channelId = parts[3];

  const state = await getPrivateVcState(channelId, db);
  const channel = interaction.guild?.channels.cache.get(channelId);

  if (!state || !channel) {
    await interaction.editReply(buildContainer({
      description: 'This private voice channel is no longer active.'
    }));
    return true;
  }

  if (interaction.user.id !== state.ownerId && interaction.user.id !== MASTER_USER_ID) {
    await interaction.editReply(buildContainer({
      description: 'Only the owner of this private voice channel can manage this channel.'
    }));
    return true;
  }

  if (action === 'rename') {
    const newName = interaction.fields.getTextInputValue('vc_name').trim().slice(0, 60);
    await channel.setName(newName, `Renamed by ${interaction.user.tag}`).catch(() => {});
    await interaction.editReply(buildContainer({
      description: `Voice channel renamed to **${newName}**.`
    }));
    return true;
  }

  if (action === 'status') {
    const newStatus = (interaction.fields.getTextInputValue('vc_status') || '').trim().slice(0, 100);
    state.status = newStatus;
    await savePrivateVcState(channelId, state, db);
    try {
      await interaction.client.rest.put(`/channels/${channelId}/voice-status`, {
        body: { status: newStatus }
      });
    } catch (err) {}
    await interaction.editReply(buildContainer({
      description: newStatus ? `VC status set to **${newStatus}**.` : 'VC status cleared.'
    }));
    await channel.send(buildControlPanel(channelId, state)).catch(() => {});
    return true;
  }

  if (action === 'transfer') {
    const rawUser = interaction.fields.getTextInputValue('target_user');
    const newOwnerId = await resolveTargetUserId(interaction.guild, rawUser);
    if (!newOwnerId) {
      await interaction.editReply(buildContainer({
        description: 'Could not find that user. Enter a valid @mention, username, or user ID.'
      }));
      return true;
    }
    if (newOwnerId === state.ownerId) {
      await interaction.editReply(buildContainer({
        description: 'That user is already the owner of this voice channel.'
      }));
      return true;
    }
    const newOwnerMember = interaction.guild.members.cache.get(newOwnerId) || await interaction.guild.members.fetch(newOwnerId).catch(() => null);
    if (!newOwnerMember || newOwnerMember.user.bot) {
      await interaction.editReply(buildContainer({
        description: 'Could not find that member in this server.'
      }));
      return true;
    }

    const oldOwnerId = state.ownerId;
    clearOwnerLeaveTimer(state);
    ownerToVcId.delete(oldOwnerId);
    state.ownerId = newOwnerId;
    if (!state.permittedIds.includes(newOwnerId)) state.permittedIds.push(newOwnerId);
    ownerToVcId.set(newOwnerId, channelId);
    await savePrivateVcState(channelId, state, db);

    await channel.permissionOverwrites.edit(newOwnerId, {
      ViewChannel: true,
      Connect: true,
      Speak: true,
      UseVAD: true,
      Stream: true,
      SendMessages: true,
      ReadMessageHistory: true,
      PrioritySpeaker: true,
      ManageChannels: true,
      MoveMembers: true,
      MuteMembers: true,
      DeafenMembers: true
    }).catch(() => {});

    await channel.permissionOverwrites.edit(oldOwnerId, {
      ManageChannels: null,
      MoveMembers: null,
      MuteMembers: null,
      DeafenMembers: null
    }).catch(() => {});

    await interaction.editReply(buildContainer({
      description: `Ownership transferred to <@${newOwnerId}>.`
    }));
    await channel.send(buildControlPanel(channelId, state)).catch(() => {});
    return true;
  }

  if (action === 'limit') {
    const raw = interaction.fields.getTextInputValue('vc_limit').trim();
    const limit = parseInt(raw, 10);
    if (isNaN(limit) || limit < 0 || limit > 99) {
      await interaction.editReply(buildContainer({
        description: 'Please enter a valid number between 0 and 99.'
      }));
      return true;
    }
    await channel.setUserLimit(limit, `Limit set by ${interaction.user.tag}`).catch(() => {});
    await interaction.editReply(buildContainer({
      description: limit === 0 ? 'User limit removed (unlimited).' : `User limit set to **${limit}**.`
    }));
    return true;
  }

  if (action === 'permit' || action === 'block') {
    const rawUser = interaction.fields.getTextInputValue('target_user');
    const targetId = await resolveTargetUserId(interaction.guild, rawUser);
    if (!targetId) {
      await interaction.editReply(buildContainer({
        description: 'Please provide a valid user ID, username, or @mention.'
      }));
      return true;
    }

    if (action === 'permit') {
      if (!state.permittedIds.includes(targetId)) state.permittedIds.push(targetId);
      state.blockedIds = (state.blockedIds || []).filter(x => x !== targetId);
      await savePrivateVcState(channelId, state, db);
      await channel.permissionOverwrites.edit(targetId, {
        ViewChannel: true,
        Connect: true,
        Speak: true,
        UseVAD: true,
        Stream: true
      }).catch(() => {});
      await interaction.editReply(buildContainer({
        description: `<@${targetId}> has been permitted to join <#${channelId}>.`
      }));
    } else {
      if (targetId === state.ownerId) {
        await interaction.editReply(buildContainer({
          description: 'You cannot block yourself from your own voice channel.'
        }));
        return true;
      }
      state.permittedIds = (state.permittedIds || []).filter(x => x !== targetId);
      if (!state.blockedIds.includes(targetId)) state.blockedIds.push(targetId);
      await savePrivateVcState(channelId, state, db);
      await channel.permissionOverwrites.edit(targetId, {
        Connect: false,
        SendMessages: null,
        ReadMessageHistory: null
      }).catch(() => {});

      const memberInVc = channel.members.get(targetId);
      if (memberInVc) {
        await memberInVc.voice.disconnect('Removed by private VC owner').catch(() => {});
      }
      await interaction.editReply(buildContainer({
        description: `<@${targetId}> has been kicked and blocked from <#${channelId}>.`
      }));
    }
    return true;
  }

  return false;
}

async function handlePrivateVcVoiceStateUpdate(oldState, newState, db = null) {
  const newChannel = newState?.channel || (newState?.channelId ? newState.guild?.channels.cache.get(newState.channelId) : null);
  const oldChannel = oldState?.channel || (oldState?.channelId ? oldState.guild?.channels.cache.get(oldState.channelId) : null);

  // Muting, deafening and streaming fire this event too. Only joins, leaves and moves matter here.
  if (newChannel?.id === oldChannel?.id) return;

  // 1. Auto-create & move when joining the Nitro VC Hub (1579390305147555851)
  if (newChannel && newChannel.id === NITRO_VC_HUB_ID && newState.member && !newState.member.user.bot) {
    const member = newState.member;
    if (!canUsePrivateVc(member)) {
      await member.voice.disconnect('Not a Nitro Booster').catch(() => {});
      return;
    }

    const existingId = ownerToVcId.get(member.id);
    const existingCh = existingId ? newState.guild.channels.cache.get(existingId) : null;
    if (existingCh) {
      await member.voice.setChannel(existingCh).catch(() => {});
    } else {
      ownerToVcId.delete(member.id);
      if (existingId) activePrivateVcs.delete(existingId);
      await createPrivateVcForMember(newState.guild, member, '', db).catch(err => {
        console.error('[PrivateVC] Hub auto-create error:', err.message);
      });
    }
    return;
  }

  // 2. When someone joins an active Private VC:
  //    - If owner rejoins, cancel the 10-second delete countdown
  //    - If VC is Private and joiner is NOT permitted, disconnect them immediately & send Allow/Deny request to VC chat!
  if (newChannel && newState.member && !newState.member.user.bot) {
    const state = await getPrivateVcState(newChannel.id, db);
    if (state) {
      if (newState.id === state.ownerId) {
        if (state.ownerLeaveTimer) {
          clearOwnerLeaveTimer(state);
          await newChannel.send(buildContainer({
            description: `Owner <@${state.ownerId}> rejoined. Deletion countdown cancelled.`,
            footer: 'AniPedia Nitro Private VC'
          })).catch(() => {});
        }
      } else if (state.mode === 'private') {
        const isAllowed = (state.permittedIds || []).includes(newState.id) || newState.id === MASTER_USER_ID;
        const isBlocked = (state.blockedIds || []).includes(newState.id);
        if (!isAllowed || isBlocked) {
          await newState.disconnect('Private VC - awaiting owner approval').catch(() => {});

          if (!isBlocked) {
            const cdKey = `${newChannel.id}_${newState.id}`;
            const lastReq = joinRequestCooldowns.get(cdKey) || 0;
            if (Date.now() - lastReq >= 20 * 1000) {
              joinRequestCooldowns.set(cdKey, Date.now());
              const row = new ActionRowBuilder().addComponents(
                new ButtonBuilder()
                  .setCustomId(`pvc_req_allow_${newChannel.id}_${newState.id}`)
                  .setLabel('Allow')
                  .setStyle(ButtonStyle.Success),
                new ButtonBuilder()
                  .setCustomId(`pvc_req_deny_${newChannel.id}_${newState.id}`)
                  .setLabel('Deny')
                  .setStyle(ButtonStyle.Danger)
              );
              await newChannel.send(buildContainer({
                title: 'Join Request',
                description: `<@${state.ownerId}> — <@${newState.id}> tried to join your private voice channel.`,
                footer: 'AniPedia Nitro Private VC',
                components: [row]
              })).catch(() => {});
            }
          }
          return;
        }
      }

      // Grant VC text chat visibility only while inside the VC
      if (newState.id !== state.ownerId) {
        await newChannel.permissionOverwrites.edit(newState.id, {
          SendMessages: true,
          ReadMessageHistory: true
        }).catch(() => {});
      }
    }

    // "Mute All" also covers people who join later, and ends when they move to another channel
    if (state?.muteAll && newState.id !== state.ownerId) {
      await setVcMute(newState.member, true);
    } else if (mutedByVc.has(newState.id)) {
      await setVcMute(newState.member, false);
    }
  }

  // 3. Handle leaving an active Private VC
  if (!oldChannel) return;
  if (newChannel && newChannel.id === oldChannel.id) return;

  const state = await getPrivateVcState(oldChannel.id, db);
  if (!state) return;

  // Hide VC text chat again when leaving the VC
  if (oldState.id !== state.ownerId) {
    await oldChannel.permissionOverwrites.edit(oldState.id, {
      SendMessages: null,
      ReadMessageHistory: null
    }).catch(() => {});
  }

  // If the main owner left, start 10-second countdown to delete VC (no matter how many users remain)
  if (oldState.id === state.ownerId) {
    clearOwnerLeaveTimer(state);
    const deleteAtUnix = Math.floor((Date.now() + 10000) / 1000);
    await oldChannel.send(buildContainer({
      title: 'Private VC Closing',
      description: `Owner <@${state.ownerId}> left the voice channel. This VC will be deleted <t:${deleteAtUnix}:R> (**10 seconds**) unless they rejoin or transfer ownership.`,
      footer: 'AniPedia Nitro Private VC'
    })).catch(() => {});

    state.ownerLeaveTimer = setTimeout(async () => {
      try {
        const currentState = activePrivateVcs.get(oldChannel.id);
        if (!currentState) return;
        const ch = oldState.guild?.channels.cache.get(oldChannel.id) || await oldState.guild?.channels.fetch(oldChannel.id).catch(() => null);
        if (!ch) {
          activePrivateVcs.delete(oldChannel.id);
          ownerToVcId.delete(currentState.ownerId);
          await deletePrivateVcState(oldChannel.id, db);
          return;
        }
        if (ch.members.has(currentState.ownerId)) {
          currentState.ownerLeaveTimer = null;
          return;
        }
        activePrivateVcs.delete(oldChannel.id);
        ownerToVcId.delete(currentState.ownerId);
        await deletePrivateVcState(oldChannel.id, db);
        await ch.delete('Private VC owner left for 10 seconds').catch(err => {
          console.error('[PrivateVC] Failed to delete VC:', err.message);
        });
      } catch (err) {
        console.error('[PrivateVC] Owner-leave delete error:', err.message);
      }
    }, 10 * 1000);
    return;
  }

  // Fallback: if VC becomes completely empty (0 humans), delete cleanly
  setTimeout(async () => {
    try {
      const currentState = activePrivateVcs.get(oldChannel.id);
      if (!currentState) return;
      const fetched = oldState.guild?.channels.cache.get(oldChannel.id);
      if (!fetched) {
        clearOwnerLeaveTimer(currentState);
        activePrivateVcs.delete(oldChannel.id);
        ownerToVcId.delete(currentState.ownerId);
        await deletePrivateVcState(oldChannel.id, db);
        return;
      }
      const humans = fetched.members.filter(m => !m.user.bot);
      if (humans.size === 0) {
        clearOwnerLeaveTimer(currentState);
        activePrivateVcs.delete(oldChannel.id);
        ownerToVcId.delete(currentState.ownerId);
        await deletePrivateVcState(oldChannel.id, db);
        await fetched.delete('Private VC auto-deleted when empty').catch(() => {});
      }
    } catch (err) {
      console.error('[PrivateVC] Auto-delete error:', err.message);
    }
  }, 2000);
}

function scheduleOwnerLeaveDelete(channel, state, db) {
  clearOwnerLeaveTimer(state);
  const deleteAtUnix = Math.floor((Date.now() + 10000) / 1000);
  channel.send(buildContainer({
    title: 'Private VC Closing',
    description: `Owner <@${state.ownerId}> left the voice channel. This VC will be deleted <t:${deleteAtUnix}:R> (**10 seconds**) unless they rejoin or transfer ownership.`,
    footer: 'AniPedia Nitro Private VC'
  })).catch(err => console.error('[PrivateVC] Closing msg send error:', err.message));

  state.ownerLeaveTimer = setTimeout(async () => {
    try {
      const currentState = activePrivateVcs.get(channel.id);
      if (!currentState) return;
      const ch = channel.guild?.channels.cache.get(channel.id) || await channel.guild?.channels.fetch(channel.id).catch(() => null);
      if (!ch) {
        activePrivateVcs.delete(channel.id);
        ownerToVcId.delete(currentState.ownerId);
        await deletePrivateVcState(channel.id, db);
        return;
      }
      if (ch.members.has(currentState.ownerId)) {
        currentState.ownerLeaveTimer = null;
        return;
      }
      activePrivateVcs.delete(channel.id);
      ownerToVcId.delete(currentState.ownerId);
      await deletePrivateVcState(channel.id, db);
      await ch.delete('Private VC owner left for 10 seconds').catch(err => {
        console.error('[PrivateVC] Sweeper failed to delete VC:', err.message);
      });
    } catch (err) {
      console.error('[PrivateVC] Owner-leave delete error:', err.message);
    }
  }, 10 * 1000);
}

let privateVcSweeper = null;
async function initPrivateVcFeature(client, db) {
  if (db) {
    try {
      const snap = await db.collection('aiko_private_vcs').get();
      snap.forEach(doc => {
        const data = doc.data();
        const state = {
          ...data,
          permittedIds: Array.isArray(data.permittedIds) ? data.permittedIds : [data.ownerId],
          blockedIds: Array.isArray(data.blockedIds) ? data.blockedIds : [],
          ownerLeaveTimer: null
        };
        activePrivateVcs.set(doc.id, state);
        ownerToVcId.set(state.ownerId, doc.id);
      });
      console.log(`[PrivateVC] Loaded ${activePrivateVcs.size} active private VC(s) from Firestore.`);
    } catch (err) {
      console.error('[PrivateVC] Firestore load error:', err.message);
    }
  }

  if (privateVcSweeper) clearInterval(privateVcSweeper);
  privateVcSweeper = setInterval(async () => {
    try {
      for (const [vcId, state] of activePrivateVcs.entries()) {
        const guild = client.guilds.cache.get(state.guildId);
        const ch = guild?.channels.cache.get(vcId);
        if (!ch) {
          clearOwnerLeaveTimer(state);
          activePrivateVcs.delete(vcId);
          ownerToVcId.delete(state.ownerId);
          await deletePrivateVcState(vcId, db);
          continue;
        }
        if (!ch.members.has(state.ownerId) && !state.ownerLeaveTimer && (Date.now() - (state.createdAt || 0) > 10000)) {
          scheduleOwnerLeaveDelete(ch, state, db);
        }
      }
    } catch (err) {
      console.error('[PrivateVC] Sweeper error:', err.message);
    }
  }, 10 * 1000);
}

module.exports = {
  initPrivateVcFeature,
  handlePrivateVcCommand,
  handlePrivateVcButton,
  handlePrivateVcModal,
  handlePrivateVcVoiceStateUpdate,
  PRIVATE_VC_TEST_MODE
};
