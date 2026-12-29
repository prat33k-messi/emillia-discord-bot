/**
 * Blacklisted Word Filter for AniPedia
 * - Whole-word matching only (prevents false positives like "document" -> "cum" or "cocktail" -> "cock")
 * - Catches basic leet-speak/symbol swaps & spaced-out single-letter bypasses
 * - Deletes message and sends a casual 5-second auto-deleting Container V2 reminder (no formal warn)
 * - Live management: <blacklist add <word>, <blacklist remove <word>, <blacklist list>
 */

const DEFAULT_BLACKLIST_WORDS = [
  'cock', 'cocksucker', 'cockhead',
  'dick', 'dickhead', 'dickface', 'dickwad', 'dickweed',
  'motherfucker', 'motherfucking',
  'cum', 'cumdump',
  'ballsack',
  'titty', 'tiddies',
  'fuckface', 'fuckhead', 'dumbfuck', 'clusterfuck', 'fuckwit', 'fucktard',
  'shithead', 'shitbag', 'shitstain',
  'asshole', 'arsehole', 'asswipe', 'asshat', 'jackass',
  'pussy', 'prick', 'cunt', 'twat', 'wanker', 'whore', 'slut', 'skank', 'pisshead',
  'nigga', 'niggas', 'nigger', 'niggers', 'nga', 'ngas', 'niga', 'nigas', 'nigg', 'nigguh', 'niggah', 'niqqa', 'niqqer', 'nygga', 'nygger'
];

const ADDED_WORDS_V2 = [
  'nigga', 'niggas', 'nigger', 'niggers', 'nga', 'ngas', 'niga', 'nigas', 'nigg', 'nigguh', 'niggah', 'niqqa', 'niqqer', 'nygga', 'nygger'
];

const REMOVED_WORDS_V3 = [
  'fuck', 'fucking', 'fucked', 'fucker',
  'shit', 'shitty', 'bullshit',
  'bitch', 'bitching', 'bastard'
];

const activeBlacklist = new Set(DEFAULT_BLACKLIST_WORDS);
const casualWarnCooldown = new Map();
let compiledRegex = null;
let dbRef = null;
let listLoaded = false;

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function rebuildBlacklistRegex() {
  const words = Array.from(activeBlacklist)
    .map(w => w.trim().toLowerCase())
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);

  if (words.length === 0) {
    compiledRegex = null;
    return;
  }

  const pattern = words.map(escapeRegex).join('|');
  // Whole-word boundaries: must not be preceded or followed by alphanumeric characters
  compiledRegex = new RegExp(`(?<![a-z0-9])(?:${pattern})(?![a-z0-9])`, 'i');
}

rebuildBlacklistRegex();

function normalizeTextForFilter(raw) {
  if (!raw) return { clean: '', leet: '', collapsedSpaces: '', dedupedTwo: '', dedupedOne: '' };

  // Remove zero-width / invisible characters
  const stripped = String(raw)
    .replace(/[\u200B-\u200D\uFEFF\u00AD]/g, '')
    .toLowerCase();

  // Standard lowercase text
  const clean = stripped;

  // Leet-speak normalized text (only common symbol/digit substitutions)
  const leet = stripped
    .replace(/@/g, 'a')
    .replace(/\$/g, 's')
    .replace(/!/g, 'i')
    .replace(/0/g, 'o')
    .replace(/1/g, 'i')
    .replace(/3/g, 'e')
    .replace(/4/g, 'a')
    .replace(/5/g, 's')
    .replace(/7/g, 't');

  // Collapse spaced/dotted/dashed single-letter bypasses like "f u c k", "n.i.g.g.a", "n-g-a"
  const collapsedSpaces = leet.replace(/\b([a-z])(?:[\s.\-_*]+([a-z])){2,}\b/g, (match) =>
    match.replace(/[\s.\-_*]+/g, '')
  );

  // Collapse elongated character bypasses like "nigggga" -> "nigga" and "ngaaa" -> "nga"
  const dedupedTwo = collapsedSpaces.replace(/([a-z])\1{2,}/g, '$1$1');
  const dedupedOne = collapsedSpaces.replace(/([a-z])\1{2,}/g, '$1');

  return { clean, leet, collapsedSpaces, dedupedTwo, dedupedOne };
}

function findBlacklistedWord(text) {
  if (!compiledRegex || !text) return null;
  const { clean, leet, collapsedSpaces, dedupedTwo, dedupedOne } = normalizeTextForFilter(text);
  for (const variant of [clean, leet, collapsedSpaces, dedupedTwo, dedupedOne]) {
    const m = variant.match(compiledRegex);
    if (m) return m[0];
  }
  return null;
}

function containsBlacklistedWord(text) {
  return Boolean(findBlacklistedWord(text));
}

async function initBlacklistFeature(db) {
  dbRef = db;
  if (!db) return;
  try {
    const doc = await db.collection('server_settings').doc('blacklisted_words').get();
    if (doc.exists) {
      const data = doc.data();
      if (Array.isArray(data.words)) {
        activeBlacklist.clear();
        for (const w of data.words) {
          if (w && typeof w === 'string') activeBlacklist.add(w.trim().toLowerCase());
        }
      }
      // One-time merge for newly added V2 words
      let changed = false;
      if (!data.v2Added) {
        for (const w of ADDED_WORDS_V2) {
          activeBlacklist.add(w);
        }
        changed = true;
      }
      // One-time removal for green-lighted V3 slang words
      if (!data.v3Cleaned) {
        for (const w of REMOVED_WORDS_V3) {
          activeBlacklist.delete(w);
        }
        changed = true;
      }
      if (changed) {
        await db.collection('server_settings').doc('blacklisted_words').set({
          words: Array.from(activeBlacklist),
          v2Added: true,
          v3Cleaned: true,
          updatedAt: new Date()
        }, { merge: true }).catch(() => {});
        console.log(`[Blacklist] Synced V2/V3 word list to Firestore (total: ${activeBlacklist.size}).`);
      }
      rebuildBlacklistRegex();
      console.log(`[Blacklist] Loaded ${activeBlacklist.size} blacklisted words from Firestore.`);
    } else {
      await db.collection('server_settings').doc('blacklisted_words').set({
        words: Array.from(activeBlacklist),
        v2Added: true,
        v3Cleaned: true,
        updatedAt: new Date()
      }).catch(() => {});
      console.log(`[Blacklist] Seeded ${activeBlacklist.size} default blacklisted words to Firestore.`);
    }
    listLoaded = true;
  } catch (err) {
    console.error('[Blacklist] Error loading blacklist from Firestore:', err.message);
  }
}

async function saveBlacklistToDb() {
  if (!dbRef) return;
  try {
    await dbRef.collection('server_settings').doc('blacklisted_words').set({
      words: Array.from(activeBlacklist),
      updatedAt: new Date()
    }, { merge: true });
  } catch (err) {
    console.error('[Blacklist] Error saving blacklist to Firestore:', err.message);
  }
}

/**
 * Checks every message for blacklisted words.
 * Returns true if the message was deleted/handled.
 */
async function handleBlacklistedWords(message, { getMemberTier, isWhitelistedUser, sendContainer, masterUserId }) {
  if (!message || !message.guild || message.author?.bot) return false;

  // Exempt Master, Whitelisted Admins, Server Owner, and Staff
  if (message.author.id === masterUserId) return false;
  if (typeof isWhitelistedUser === 'function' && isWhitelistedUser(message.member || message.author)) return false;
  if (message.guild.ownerId === message.author.id) return false;
  if (typeof getMemberTier === 'function' && getMemberTier(message.member) >= 1) return false;

  const content = message.content || '';
  if (!content.trim()) return false;

  const matchedWord = findBlacklistedWord(content);
  if (!matchedWord) return false;

  // Delete the message
  await message.delete().catch(() => {});

  // Casual auto-deleting warning (3s cooldown per user to avoid flooding chat)
  const now = Date.now();
  const lastWarn = casualWarnCooldown.get(message.author.id) || 0;
  if (now - lastWarn > 3000) {
    casualWarnCooldown.set(message.author.id, now);
    const casualText = `<@${message.author.id}> • Please refrain from using \`${matchedWord}\` and keep the chat friendly!`;
    try {
      const warnMsg = typeof sendContainer === 'function'
        ? await sendContainer(message.channel, casualText).catch(() => null)
        : await message.channel.send(casualText).catch(() => null);

      if (warnMsg && typeof warnMsg.delete === 'function') {
        setTimeout(() => {
          warnMsg.delete().catch(() => {});
        }, 5000);
      }
    } catch (e) {}
  }

  return true;
}

/**
 * Handles <blacklist add/remove/list commands (Master / Staff Tier 2+)
 */
async function handleBlacklistCommand(message, { getMemberTier, isWhitelistedUser, sendContainer, masterUserId }) {
  const content = (message.content || '').trim();
  if (!content.startsWith('<') && !content.startsWith('-')) return false;

  const clean = content.slice(1).trim();
  const parts = clean.split(/\s+/);
  const cmd = (parts[0] || '').toLowerCase();
  if (cmd !== 'blacklist' && cmd !== 'badwords') return false;

  const isAllowed = message.author.id === masterUserId ||
    (typeof isWhitelistedUser === 'function' && isWhitelistedUser(message.author)) ||
    (typeof getMemberTier === 'function' && getMemberTier(message.member) >= 2);

  if (!isAllowed) {
    await sendContainer(message, `<@${message.author.id}> • Only Senior Staff and Master can manage the blacklisted word list!`).catch(() => {});
    return true;
  }

  const sub = (parts[1] || '').toLowerCase();
  const targetWord = parts.slice(2).join(' ').trim().toLowerCase();

  // Saving before the list has loaded would replace it with the defaults
  if (dbRef && !listLoaded && ['add', 'remove', 'delete', 'del'].includes(sub)) {
    await initBlacklistFeature(dbRef);
    if (!listLoaded) {
      await sendContainer(message, `<@${message.author.id}> • The word list couldn't be loaded right now. Please try again in a moment.`).catch(() => {});
      return true;
    }
  }

  if (sub === 'add') {
    if (!targetWord) {
      await sendContainer(message, `<@${message.author.id}> • Please specify a word to add: \`<blacklist add <word>\``).catch(() => {});
      return true;
    }
    activeBlacklist.add(targetWord);
    rebuildBlacklistRegex();
    await saveBlacklistToDb();
    await message.delete().catch(() => {});
    const sent = await sendContainer(message.channel, `<@${message.author.id}> • Added \`${targetWord}\` to the blacklisted words filter.`).catch(() => null);
    if (sent && typeof sent.delete === 'function') setTimeout(() => sent.delete().catch(() => {}), 5000);
    return true;
  }

  if (sub === 'remove' || sub === 'delete' || sub === 'del') {
    if (!targetWord) {
      await sendContainer(message, `<@${message.author.id}> • Please specify a word to remove: \`<blacklist remove <word>\``).catch(() => {});
      return true;
    }
    const existed = activeBlacklist.delete(targetWord);
    rebuildBlacklistRegex();
    await saveBlacklistToDb();
    await sendContainer(
      message,
      existed
        ? `<@${message.author.id}> • Removed \`${targetWord}\` from the blacklisted words filter.`
        : `<@${message.author.id}> • \`${targetWord}\` was not in the blacklist.`
    ).catch(() => {});
    return true;
  }

  if (sub === 'list') {
    const wordsList = Array.from(activeBlacklist).sort().map(w => `\`${w}\``).join(', ');
    await sendContainer(message, {
      title: 'Blacklisted Words Filter',
      description: `Total Words: **${activeBlacklist.size}**\n\n${wordsList || 'None'}`,
      footer: 'AniPedia Sanctuary • Whole-Word Filter Active'
    }).catch(() => {});
    return true;
  }

  await sendContainer(message, `<@${message.author.id}> • Usage: \`<blacklist add <word>\`, \`<blacklist remove <word>\`, or \`<blacklist list>\``).catch(() => {});
  return true;
}

module.exports = {
  initBlacklistFeature,
  handleBlacklistedWords,
  handleBlacklistCommand,
  containsBlacklistedWord
};
