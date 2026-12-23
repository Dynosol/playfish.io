// Word-list filter shared in spirit with src/utils/profanityFilter.ts on the client.
// (bad-words v4 can't be require()d from this CommonJS build, so the previous version silently
// fell back to allowing everything.)
const BLOCKED_WORDS = [
  'ass', 'asshole', 'bastard', 'bitch', 'cock', 'cunt', 'damn', 'dick',
  'fuck', 'fucking', 'fucker', 'goddamn', 'hell', 'motherfucker', 'nigger',
  'nigga', 'piss', 'prick', 'pussy', 'shit', 'slut', 'whore', 'fag', 'faggot',
  'retard', 'retarded', 'crap', 'douche', 'jackass', 'twat', 'wanker',
];

const patterns = BLOCKED_WORDS.map(word => new RegExp(`\\b${word}\\b`, 'gi'));

/**
 * Check if a string contains profanity
 * @param text - The text to check
 * @returns true if the text contains profanity
 */
export function containsProfanity(text: string): boolean {
  return patterns.some(pattern => {
    pattern.lastIndex = 0;
    return pattern.test(text);
  });
}

/**
 * Clean profanity from a string by replacing with asterisks
 * @param text - The text to clean
 * @returns The cleaned text with profanity replaced
 */
export function cleanProfanity(text: string): string {
  return patterns.reduce((cleaned, pattern) => cleaned.replace(pattern, match => '*'.repeat(match.length)), text);
}

/**
 * Validate a name (username or lobby name) for profanity
 * @param name - The name to validate
 * @returns An error message if invalid, null if valid
 */
export function validateNameForProfanity(name: string): string | null {
  if (containsProfanity(name)) {
    return 'Name contains inappropriate language';
  }
  return null;
}
