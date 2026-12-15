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
const AIKO_CATEGORY_ID = '1579388928253894706';

// Testing Mode: true = ONLY Master (1013822181379162142) can use <privatevc
let PRIVATE_VC_TEST_MODE = true;

// Map<channelId, { ownerId, guildId, locked, hidden }>
const activePrivateVcs = new Map();
// Map<ownerId, channelId>
const ownerToVcId = new Map();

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
  return member.id === MASTER_USER_ID || isNitroBooster(member);
}

function buildControlPanel(channelId, state) {
  const row1 = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`pvc_rename_${channelId}`)
      .setLabel('Rename')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`pvc_limit_${channelId}`)
      .setLabel('Set Limit')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`pvc_lock_${channelId}`)
      .setLabel(state.locked ? 'Unlock' : 'Lock')
      .setStyle(state.locked ? ButtonStyle.Success : ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(`pvc_hide_${channelId}`)
      .setLabel(state.hidden ? 'Unhide' : 'Hide')
      .setStyle(state.hidden ? ButtonStyle.Success : ButtonStyle.Secondary)
  );

  const row2 = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`pvc_permit_${channelId}`)
      .setLabel('Permit User')
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(`pvc_block_${channelId}`)
      .setLabel('Kick / Block')
      .setStyle(ButtonStyle.Danger),
    new ButtonBuilder()
      .setCustomId(`pvc_delete_${channelId}`)
      .setLabel('Delete VC')
      .setStyle(ButtonStyle.Danger)
  );

  return buildContainer({
    title: 'Private VC Controls',
    description:
      `Owner: <@${state.ownerId}>\n` +
      `Status: ${state.locked ? 'Locked' : 'Unlocked'} | ${state.hidden ? 'Hidden' : 'Visible'}\n\n` +
      `Use the buttons below to manage your private voice channel. It will delete automatically when empty.`,
    footer: 'AniPedia Nitro Private VC',
    components: [row1, row2]
  });
}

function extractUserId(raw) {
  if (!raw) return null;
  const match = raw.match(/\d{15,22}/);
  return match ? match[0] : null;
}

async function handlePrivateVcCommand(message, sendContainer) {
  if (!message || !message.guild || message.author.bot) return false;

  const trimmed = (message.content || '').trim();
  const clean = trimmed.replace(/^[<-]/, '').trim();
  const parts = clean.split(/\s+/);
  const cmd = (parts[0] || '').toLowerCase();

  if (cmd !== 'privatevc') return false;

  // Access check: testing mode (Master only) or Nitro Booster
  if (!canUsePrivateVc(message.member)) {
    await sendContainer(message, 'Sorry, this feature is not available for every member.');
    return true;
  }

  const guild = message.guild;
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
  const vcName = customName || `${message.member.displayName}'s VC`;
  const parentCategory = guild.channels.cache.get(AIKO_CATEGORY_ID) || null;

  try {
    const newVc = await guild.channels.create({
      name: vcName,
      type: ChannelType.GuildVoice,
      parent: parentCategory ? parentCategory.id : undefined,
      permissionOverwrites: [
        {
          id: guild.id,
          allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect, PermissionFlagsBits.Speak]
        },
        {
          id: ownerId,
          allow: [
            PermissionFlagsBits.ViewChannel,
            PermissionFlagsBits.Connect,
            PermissionFlagsBits.Speak,
            PermissionFlagsBits.ManageChannels,
            PermissionFlagsBits.MoveMembers,
            PermissionFlagsBits.MuteMembers,
            PermissionFlagsBits.DeafenMembers
          ]
        }
      ],
      reason: `Private Nitro VC created by ${message.author.tag}`
    });

    const state = {
      ownerId,
      guildId: guild.id,
      locked: false,
      hidden: false
    };
    activePrivateVcs.set(newVc.id, state);
    ownerToVcId.set(ownerId, newVc.id);

    // Move creator into the new VC if already in a voice channel
    if (message.member.voice?.channel) {
      await message.member.voice.setChannel(newVc).catch(() => {});
    }

    // Post control panel inside the VC's text chat
    const panelPayload = buildControlPanel(newVc.id, state);
    await newVc.send(panelPayload).catch(() => {});

    await sendContainer(message, `Your private voice channel has been created: <#${newVc.id}>. It will delete automatically when everyone leaves.`);
  } catch (err) {
    console.error('[PrivateVC] Failed to create VC:', err);
    await sendContainer(message, `Could not create private voice channel: ${err.message}`);
  }

  return true;
}

async function handlePrivateVcButton(interaction) {
  const id = interaction.customId || '';
  if (!id.startsWith('pvc_')) return false;

  const parts = id.split('_');
  const action = parts[1];
  const channelId = parts[2];

  const state = activePrivateVcs.get(channelId);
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

  if (action === 'lock') {
    state.locked = !state.locked;
    await channel.permissionOverwrites.edit(interaction.guild.id, {
      Connect: !state.locked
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
    return true;
  }

  if (action === 'delete') {
    activePrivateVcs.delete(channelId);
    ownerToVcId.delete(state.ownerId);
    await interaction.reply(buildContainer({
      description: 'Deleting private voice channel.',
      ephemeral: true
    })).catch(() => {});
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
            .setMinLength(10)
            .setMaxLength(32)
            .setRequired(true)
        )
      );
    await interaction.showModal(modal);
    return true;
  }

  return false;
}

async function handlePrivateVcModal(interaction) {
  const id = interaction.customId || '';
  if (!id.startsWith('pvc_modal_')) return false;

  const parts = id.split('_');
  const action = parts[2];
  const channelId = parts[3];

  const state = activePrivateVcs.get(channelId);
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
      description: 'Only the owner of this private voice channel can manage this channel.',
      ephemeral: true
    }));
    return true;
  }

  if (action === 'rename') {
    const newName = interaction.fields.getTextInputValue('vc_name').trim().slice(0, 60);
    await channel.setName(newName, `Renamed by ${interaction.user.tag}`).catch(() => {});
    await interaction.reply(buildContainer({
      description: `Voice channel renamed to **${newName}**.`,
      ephemeral: true
    }));
    return true;
  }

  if (action === 'limit') {
    const raw = interaction.fields.getTextInputValue('vc_limit').trim();
    const limit = parseInt(raw, 10);
    if (isNaN(limit) || limit < 0 || limit > 99) {
      await interaction.reply(buildContainer({
        description: 'Please enter a valid number between 0 and 99.',
        ephemeral: true
      }));
      return true;
    }
    await channel.setUserLimit(limit, `Limit set by ${interaction.user.tag}`).catch(() => {});
    await interaction.reply(buildContainer({
      description: limit === 0 ? 'User limit removed (unlimited).' : `User limit set to **${limit}**.`,
      ephemeral: true
    }));
    return true;
  }

  if (action === 'permit' || action === 'block') {
    const rawUser = interaction.fields.getTextInputValue('target_user');
    const targetId = extractUserId(rawUser);
    if (!targetId) {
      await interaction.reply(buildContainer({
        description: 'Please provide a valid user ID or mention.',
        ephemeral: true
      }));
      return true;
    }

    if (action === 'permit') {
      await channel.permissionOverwrites.edit(targetId, {
        ViewChannel: true,
        Connect: true,
        Speak: true
      }).catch(() => {});
      await interaction.reply(buildContainer({
        description: `<@${targetId}> has been permitted to join <#${channelId}>.`,
        ephemeral: true
      }));
    } else {
      if (targetId === state.ownerId) {
        await interaction.reply(buildContainer({
          description: 'You cannot block yourself from your own voice channel.',
          ephemeral: true
        }));
        return true;
      }
      await channel.permissionOverwrites.edit(targetId, {
        Connect: false
      }).catch(() => {});

      const memberInVc = channel.members.get(targetId);
      if (memberInVc) {
        await memberInVc.voice.disconnect('Removed by private VC owner').catch(() => {});
      }
      await interaction.reply(buildContainer({
        description: `<@${targetId}> has been kicked and blocked from <#${channelId}>.`,
        ephemeral: true
      }));
    }
    return true;
  }

  return false;
}

async function handlePrivateVcVoiceStateUpdate(oldState, newState) {
  const oldChannel = oldState?.channel;
  if (!oldChannel) return;
  if (!activePrivateVcs.has(oldChannel.id)) return;

  // Give Discord a brief moment to settle member cache
  setTimeout(async () => {
    try {
      const state = activePrivateVcs.get(oldChannel.id);
      if (!state) return;
      const fetched = oldState.guild?.channels.cache.get(oldChannel.id);
      if (!fetched) {
        activePrivateVcs.delete(oldChannel.id);
        ownerToVcId.delete(state.ownerId);
        return;
      }
      const humans = fetched.members.filter(m => !m.user.bot);
      if (humans.size === 0) {
        activePrivateVcs.delete(oldChannel.id);
        ownerToVcId.delete(state.ownerId);
        await fetched.delete('Private VC auto-deleted when empty').catch(() => {});
      }
    } catch (err) {
      console.error('[PrivateVC] Auto-delete error:', err.message);
    }
  }, 2000);
}

module.exports = {
  handlePrivateVcCommand,
  handlePrivateVcButton,
  handlePrivateVcModal,
  handlePrivateVcVoiceStateUpdate,
  PRIVATE_VC_TEST_MODE
};
