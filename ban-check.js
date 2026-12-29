const UNKNOWN_BAN = 10026;

/**
 * Checks one user instead of fetching the whole ban list, which stops at 1000 entries.
 * Throws if Discord can't be reached, so "couldn't check" is never read as "not banned".
 */
async function isUserBanned(guild, userId) {
  try {
    await guild.bans.fetch({ user: userId, force: true });
    return true;
  } catch (err) {
    if (err.code === UNKNOWN_BAN) return false;
    throw err;
  }
}

module.exports = { isUserBanned };
