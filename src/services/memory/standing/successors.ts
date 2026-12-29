// SPDX-License-Identifier: Apache-2.0

/**
 * Finds the later work that says it took the place of an older memory. Pure text rules: no model call, no cost, the
 * same answer every time, and the sentence that produced it is shown so a person can judge it.
 *
 * The rule asks for three things together, because each alone is common in ordinary work:
 *   1. both memories name the same file,
 *   2. the later one has a sentence that says something was replaced, removed or moved away from,
 *   3. what that sentence says was replaced is named in the older memory's title, by a word the later title does not
 *      also use for what it does now ("Session storage moved from Redis to Postgres": Redis, not session).
 */

const CUE_BEFORE_OBJECT = /\b(?:replac(?:es|ed|ing)|supersed(?:es|ed|ing)|instead of|rather than|(?:moved|migrated|switched|changed)(?: away)? from|no longer (?:use|uses|using|needs?|relies on|depends on)|(?:removed|dropped|retired|deleted|reverted)(?! (?:from|by|in|on|after|before|with)\b))\s+/gi;
const CUE_AFTER_OBJECT = /\s(?:(?:was|were|is|are|has been|have been)\s+)?(?:(?:replaced|superseded) by|removed|dropped|retired|deprecated|reverted|no longer)\b/gi;
/** Where the words about the replaced thing end. */
const OBJECT_END = /[.;:,()]|\s(?:to|by|with|after|because|since|for|when|so|and|but|which|that|in|on|at|from)\s/i;
/** How many words before "was removed" can name what was removed. */
const OBJECT_WORDS_BEFORE = 4;

const COMMON_WORDS = new Set(('the and for not are but was has had its one two all any can our out per via too who how why '
  + 'about after also because been before could does every from have into just made make more most must '
  + 'need needs never only other over same should some such than that their them then there these they this those through '
  + 'time under used uses using very were what when where which while will with without work works would your code file files '
  + 'function module project change changes changed added adds removed fixed fixes update updated updates support test tests '
  + 'new old now runs run lives kept keep keeps stored store data').split(' '));

/** Lower-case words of a title or phrase that can identify a subject. Plurals fold into their singular. */
export function subjectTerms(text: string): string[] {
  const words = text.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}_.-]*[\p{L}\p{N}]/gu) ?? [];
  return [...new Set(words.filter(word => word.length > 2 && !COMMON_WORDS.has(word))
    .map(word => (word.length > 4 && /[^siu]s$/.test(word) ? word.slice(0, -1) : word)))];
}

export interface ReplacementClaim { sentence: string; object: string }

/** Every "X was replaced" statement in a memory's own words. */
export function replacementClaims(texts: ReadonlyArray<string | null | undefined>): ReplacementClaim[] {
  const claims: ReplacementClaim[] = [];
  for (const text of texts) {
    if (!text) continue;
    for (const sentence of text.split(/(?<=[.!?])\s+(?=\S)/)) {
      for (const match of sentence.matchAll(CUE_BEFORE_OBJECT)) {
        const rest = sentence.slice(match.index + match[0].length);
        const end = rest.search(OBJECT_END);
        claims.push({ sentence: sentence.trim(), object: end < 0 ? rest : rest.slice(0, end) });
      }
      for (const match of sentence.matchAll(CUE_AFTER_OBJECT)) {
        const clause = sentence.slice(0, match.index).split(/[.;:,()]\s/).pop() ?? '';
        claims.push({ sentence: sentence.trim(), object: clause.split(/\s+/).slice(-OBJECT_WORDS_BEFORE).join(' ') });
      }
    }
  }
  return claims.filter(claim => claim.object.trim() !== '');
}

/**
 * The claim in `later` that names `olderTitle`'s subject, or null. The terms that are only in the replaced part decide:
 * a word the later title also uses for the new state says what the two are about, not what went away.
 */
export function claimAgainst(claims: readonly ReplacementClaim[], laterTitle: string, olderTitle: string): { sentence: string; terms: string[] } | null {
  const older = new Set(subjectTerms(olderTitle));
  if (older.size === 0) return null;
  let best: { sentence: string; terms: string[] } | null = null;
  for (const claim of claims) {
    const outside = new Set(subjectTerms(laterTitle.replace(claim.object, ' ')));
    // The claim can be in the narrative, where the title names the replaced thing once more; that use is not the new state.
    const titleClaims = replacementClaims([laterTitle]).flatMap(own => subjectTerms(own.object));
    const terms = subjectTerms(claim.object).filter(term => older.has(term) && (!outside.has(term) || titleClaims.includes(term)));
    if (terms.length > (best?.terms.length ?? 0)) best = { sentence: claim.sentence, terms };
  }
  return best;
}
