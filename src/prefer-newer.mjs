// For every file the spine seeds into the profile: seeding is copy-if-missing, so readers take
// whichever of the profile and shipped copies has the newer mtime. A git pull lands an upgrade; a
// later edit of the profile copy wins again.
import { existsSync, statSync } from 'node:fs';

// An unreadable stat sorts oldest; a tie goes to the profile.
const defaultMtimeOf = (p) => { try { return statSync(p).mtimeMs; } catch { return 0; } };

// The copy in effect, or null when neither exists. Never throws.
export function preferNewer(profilePath, shippedPath, { exists = existsSync, mtimeOf = defaultMtimeOf } = {}) {
  const hasProfile = exists(profilePath);
  const hasShipped = exists(shippedPath);
  if (!hasProfile) return hasShipped ? shippedPath : null;
  if (!hasShipped) return profilePath;
  return mtimeOf(shippedPath) > mtimeOf(profilePath) ? shippedPath : profilePath;
}
