import { spokenOf } from "./align.ts"
import { BLANK, LABELS } from "./letters.ts"

/*
 * The syllables a word is sung in, as a person charting the song would
 * split it: a note a syllable. English spelling doesn't say, so this is a
 * set of rules (vowel groups, silent e, "-ed" and "-es", vowels that meet
 * without joining, contractions) and a list of the common words the rules
 * get wrong. Measured against hand-made UltraStar charts (the same number
 * of syllables in a word as the chart's author gave it notes), it agrees on
 * about as many words as two charts of one song agree with each other; see
 * `scripts/syllables-vs-charts.ts`.
 *
 * Each syllable says where it starts among the word's letters as the
 * alignment model spells them (`tokensOf` in `align.ts`), and where its
 * vowel does, so that the letters' times say when it is sung.
 */

export interface Syllable {
  /** Its letters, lower case. */
  readonly text: string
  /** Where it starts among the word's letters (`tokensOf`). */
  readonly letter: number
  /** Where its vowel starts among them. */
  readonly vowel: number
}

/**
 * Words the rules get wrong, split as they are sung. Mostly vowels dropped
 * in speech ("ev-ry"), a final e that is said, and pairs of vowels that are
 * two syllables in one word and one in the next.
 */
const SPLIT: ReadonlyMap<string, ReadonlyArray<string>> = new Map(
  [
    // A vowel that is written and not sung.
    "ev-ery ev-ery-thing ev-ery-one ev-ery-bo-dy ev-ery-where ev-ery-day ev-ery-time ev-ening",
    "dif-ferent dif-ference dif-ferent-ly bus-iness fav-orite wednes-day beau-ti-ful-ly",
    "some-thing some-times some-time some-one some-bo-dy some-where some-how some-day some-what",
    "awe-some lone-some whole-some hand-some tire-some",
    "life-time day-time night-time mean-while there-fore fore-head fare-well",
    "fire-work fire-fly fire-place fire-light home-work home-town home-sick home-made base-ball",
    "love-sick life-line side-walk grave-yard shore-line time-line name-sake juke-box dance-floor goose-bump",
    "nine-teen nine-ties",
    // Vowels that meet in one syllable, or don't.
    "peo-ple i-de-a cre-ate cre-at-ed cre-a-tion cre-a-ture a-re-a re-al-i-ty re-al-ize re-al-ized re-al-ise",
    "re-al-ised re-act re-ac-tion the-a-ter the-a-tre po-em po-et po-et-ry ru-in ru-ined flu-id gen-u-ine",
    "mu-se-um re-u-nion no-el jo-ey zo-e chlo-e o-a-sis ko-a-la cha-os ka-ra-o-ke na-ive mo-sa-ic",
    "di-a-ry di-a-logue vi-o-lin sci-ence su-i-cide he-ro-in he-ro-ine",
    "sol-dier mar-riage car-riage par-lia-ment dia-mond sav-ior sav-iour be-hav-ior sen-ior jun-ior",
    "cal-i-for-nia prayer ba-sic-ally",
    "de-i-ty a-the-ist re-in-vent",
    "does-n't",
    // A final e that is said.
    "may-be re-ci-pe ca-fe fi-an-ce a-po-stro-phe ca-ta-stro-phe ka-ra-te a-do-be co-yo-te se-sa-me a-ni-me",
    "ni-ke jes-se jo-se be-yon-ce kan-ye for-te lat-te fi-na-le u-ku-le-le pe-ne-lo-pe her-mi-o-ne",
    "el-e-ment im-ple-ment sup-ple-ment com-ple-ment",
    // "-ed" and "-es" that are said, or not.
    "na-ked wick-ed sa-cred ha-tred kin-dred hun-dred be-lov-ed crook-ed wretch-ed rug-ged rag-ged jag-ged",
    "aches clothes",
    "ar-gue ar-gued",
    // Said shorter, or longer, than written.
    "aren't weren't isle aisle is-land y'all",
    "rhy-thm gim-me lem-me c'-mon",
    "o-k o-kay",
    "one once",
    "eye eyed aye bye buy guy"
  ]
    .join(" ")
    .split(" ")
    .map((split) => [split.replaceAll("-", ""), split.split("-")] as const)
)

/** A known word's split, or that of the word it is with a tail ("everybody's", "diamonds"). */
const knownSplit = (word: string): ReadonlyArray<string> | undefined => {
  const known = SPLIT.get(word)
  if (known !== undefined) return known
  const tail = /^(.+?)('s|'ll|'d|'ve|'re|s)$/.exec(word)
  const stem = tail === null ? undefined : SPLIT.get(tail[1] ?? "")
  const last = stem?.at(-1)
  return stem === undefined || last === undefined ? undefined : [...stem.slice(0, -1), last + (tail?.[2] ?? "")]
}

/**
 * A silent e inside a word, before an ending: "love-ly", "care-less",
 * "move-ment", "lone-li-ness", "safe-ty". Answers where the e is, or -1.
 */
const silentInside = (word: string): number => {
  const found =
    /^(.*[aeiouy][^aeiouy']{1,2})e(?:ly|less|lessly|lessness|ful|fully|ments?|ness|liness|liest|lier|ty)$/.exec(word)
  const stem = found?.[1]
  if (stem === undefined) return -1
  // "gen-tle-ness": the e of a consonant and "le" is sung.
  if (/[^aeiouyl]l$/.test(stem)) return -1
  return stem.length
}

/** Sounds without a vowel letter that are still one syllable, not letters said one by one. */
const HUMS = /^(?:h*m+|m+h+m*|s+h+|p+s+t+|b+r+|g+r+|p*f+t*|t+s+k*|z+|n+|x+|n+t+h+)$/

const isVowelLetter = (char: string | undefined): boolean => char !== undefined && "aeiou".includes(char)
const isLetter = (char: string | undefined): boolean => char !== undefined && char >= "a" && char <= "z"

/** Consonants that may start a syllable together. */
const ONSETS = new Set(
  (
    "bl br ch cl cr dr fl fr gl gr ph pl pr sc sh sk sl sm sn sp st sw th tr tw wh wr kn gn qu " +
    "chr sch scr shr spl spr squ str thr"
  ).split(" ")
)

/**
 * Which letters of `word` (lower case letters and apostrophes) are vowels:
 * a, e, i, o, u; y unless it starts a syllable ("you", "beyond"); not the u
 * of "qu".
 */
const vowelsIn = (word: string): Array<boolean> => {
  const vowels = Array.from(word, (char) => isVowelLetter(char))
  for (let i = 0; i < word.length; i++) {
    const char = word[i]
    if (char === "u" && word[i - 1] === "q") vowels[i] = false
    if (char !== "y") continue
    const before = isVowelLetter(word[i - 1])
    const after = isVowelLetter(word[i + 1])
    vowels[i] = !(after && (i === 0 || before))
  }
  return vowels
}

/** Whether the vowels `a` then `b`, met in `word` at `at`, are sung apart. */
const apart = (word: string, vowels: ReadonlyArray<boolean>, at: number): boolean => {
  const a = word[at]
  const b = word[at + 1]
  const before = word[at - 1]
  const rest = word.slice(at + 2)
  const pair = `${a}${b}`
  // A y sung as a vowel, then another: "an-y-one", "cry-ing".
  if (a === "y") return !isVowelLetter(before) && before !== undefined
  // The same vowel held ("ooh", "yeaah") is never two.
  if (a === b) return false
  switch (pair) {
    case "ia":
      // "spe-cial", "Chris-tian", "mar-riage".
      return !("ctsg".includes(before ?? "") && /^(?:[ln]|s?$)/.test(rest))
    case "io":
      // "na-tion", "mil-lion", "pre-cious".
      if (!/^(?:n|us)/.test(rest)) return true
      if ("ln".includes(before ?? "")) return at < 2
      return !"tscgxh".includes(before ?? "")
    case "iu":
      return true
    case "ie":
      // "qui-et"; "eas-i-er", "hap-pi-est"; "sci-ence", "cli-ent".
      if (/^t(?:s|y|ies|ly)?$/.test(rest)) return true
      if ((rest === "r" || rest === "st" || rest === "rs") && at >= 2 && vowels.slice(0, at - 1).some(Boolean)) {
        return true
      }
      return /^n(?:ce|t|ts|ces)$/.test(rest) && !"ct".includes(before ?? "")
    case "ua":
      return !"qg".includes(before ?? "")
    case "ue":
      return /^(?:t|ts|nt|nce)$/.test(rest) && !"qg".includes(before ?? "")
    case "uo":
      return !"q".includes(before ?? "")
    case "eo":
      // "vid-e-o"; "pi-geon", "gor-geous".
      return !("gt".includes(before ?? "") || (before === "h" && word[at - 2] === "c"))
    case "ei":
    case "oi":
    case "ui":
      // "be-ing", "go-ing", "ech-o-ing": an "-ing" after a vowel is its own.
      if (pair === "ui" && "qg".includes(before ?? "")) return false
      return /^ng(?:s|ly)?$/.test(rest)
    case "ao":
      return true
    case "oe":
      return false
    default:
      return false
  }
}

interface Nucleus {
  /** Where its vowel starts, and where the letters after its vowel start. */
  readonly from: number
  readonly to: number
  /** A consonant sung as a syllable ("did-n't"): it starts on itself. */
  readonly bare?: boolean
}

/** The vowels a part of a word (no spaces or hyphens) is sung on, by the rules. */
const nucleiOf = (word: string): Array<Nucleus> => {
  const vowels = vowelsIn(word)
  const nuclei: Array<Nucleus> = []
  let i = 0
  while (i < word.length) {
    if (vowels[i] !== true) {
      i++
      continue
    }
    let j = i
    while (j + 1 < word.length && vowels[j + 1] === true && !apart(word, vowels, j)) j++
    nuclei.push({ from: i, to: j + 1 })
    i = j + 1
  }
  // What the word ends in, apart from a contraction's tail ("'s", "'ll"), whose own vowels aren't sung.
  const tail = /'(?:s|d|m|re|ve|ll)$/.exec(word)
  const end = tail === null ? word.length : tail.index
  for (let k = nuclei.length - 1; k >= 0; k--) if ((nuclei[k]?.from ?? 0) >= end) nuclei.splice(k, 1)
  const inside = silentInside(word.slice(0, end))
  const quiet = nuclei.findIndex((nucleus) => nucleus.from === inside && nucleus.to === inside + 1)
  if (quiet > 0) nuclei.splice(quiet, 1)
  const last = nuclei.at(-1)
  if (last !== undefined && last.to - last.from === 1 && word[last.from] === "e" && nuclei.length > 1) {
    const after = word.slice(last.to, end)
    const before = word[last.from - 1] ?? ""
    const twoBefore = word[last.from - 2] ?? ""
    // A consonant then "le" is a syllable of its own: "lit-tle", "trou-bled".
    const syllabicL = before === "l" && isLetter(twoBefore) && !vowels[last.from - 2] && twoBefore !== "l"
    let silent = false
    if (after === "") silent = !syllabicL
    else if (after === "s") silent = !syllabicL && !/(?:[szxcg]|ch|sh)$/.test(word.slice(0, last.from))
    else if (after === "d") {
      silent =
        !syllabicL && !"td".includes(before) && !(before === "r" && isLetter(twoBefore) && !vowels[last.from - 2])
    }
    if (silent) nuclei.pop()
  }
  // "tongue", "leagues": a final "gue" is the g alone.
  const gue = nuclei.at(-1)
  if (gue !== undefined && nuclei.length > 1 && /^gues?$/.test(word.slice(gue.from - 1, end))) nuclei.pop()
  // Consonants sung as a syllable: "did-n't", "it-'ll", "would-'ve", "else-'s", "rac-is-m".
  const add = (at: number) => nuclei.push({ from: at, to: at + 1, bare: true })
  const nt = word.indexOf("n't")
  if (nt > 0 && vowels[nt - 1] !== true && isLetter(word[nt - 1])) add(nt)
  if (tail !== null && tail.index > 0 && nuclei.length > 0) {
    const before = word[tail.index - 1] ?? ""
    const closed = isLetter(before) && vowels[tail.index - 1] !== true && !"wyrh".includes(before)
    if (closed && (tail[0] === "'ll" || tail[0] === "'ve")) add(tail.index + 1)
    if (tail[0] === "'s" && /(?:[szx]|[cszg]e|ch|sh)$/.test(word.slice(0, end))) add(tail.index + 1)
  }
  if (/(?:[^aeiouy]s|th)m$/.test(word.slice(0, end)) && nuclei.length > 0) add(end - 1)
  return nuclei.sort((a, b) => a.from - b.from)
}

/** Two letters that are one sound. */
const DIGRAPHS = new Set(["th", "sh", "ch", "ph", "wh", "gh"])

/** Where each syllable starts: the consonants before its vowel that can start one. */
const startsOf = (word: string, nuclei: ReadonlyArray<Nucleus>): Array<number> =>
  nuclei.map((nucleus, k) => {
    const before = nuclei[k - 1]
    if (before === undefined) return 0
    if (nucleus.bare === true) return nucleus.from
    let from = before.to
    const to = nucleus.from
    // An apostrophe stays with what it follows.
    while (from < to && word[from] === "'") from++
    const cluster = word.slice(from, to)
    if (cluster.length <= 1 || DIGRAPHS.has(cluster)) return from
    // "lit-tle", "trou-bles": the consonant before a sung "le" starts it.
    if (cluster.endsWith("l") && /^e[sd]?$/.test(word.slice(to)) && !"aeiouy".includes(cluster.at(-2) ?? "a")) {
      return DIGRAPHS.has(cluster.slice(-3, -1)) && cluster.length > 3 ? to - 3 : to - 2
    }
    // "sing-ing", "lock-et": ng and ck close the syllable before.
    if (cluster === "ng" || cluster === "ck") return to
    for (let take = Math.min(3, cluster.length - 1); take >= 2; take--) {
      if (ONSETS.has(cluster.slice(-take))) return to - take
    }
    return to - 1
  })

/** Runs of three or more of a letter ("yeaaah", "ooooh") brought down to two, and where each kept letter was. */
const unstretched = (word: string): { readonly text: string; readonly places: ReadonlyArray<number> } => {
  let text = ""
  const places: Array<number> = []
  for (let i = 0; i < word.length; i++) {
    if (i >= 2 && word[i] === word[i - 1] && word[i] === word[i - 2]) continue
    text += word[i]
    places.push(i)
  }
  return { text, places }
}

interface PartSyllable {
  readonly start: number
  readonly vowel: number
}

/** The syllables of one part of a word: lower case letters and apostrophes. */
const partSyllables = (part: string): Array<PartSyllable> => {
  if (!/[a-z]/.test(part)) return []
  const { text, places } = unstretched(part)
  const placed = (at: number) => places[at] ?? 0
  // Letters said one by one: "TV", "DJ".
  if (text.length >= 2 && text.length <= 4 && !/[aeiouy']/.test(text) && !HUMS.test(text)) {
    return Array.from(text, (_, i) => ({ start: placed(i), vowel: placed(i) }))
  }
  const known = knownSplit(text)
  if (known !== undefined) {
    const vowels = vowelsIn(text)
    let at = 0
    return known.map((piece) => {
      const start = at
      at += piece.length
      let vowel = start
      while (vowel < at - 1 && vowels[vowel] !== true) vowel++
      return { start: placed(start), vowel: placed(vowels[vowel] === true ? vowel : start) }
    })
  }
  const nuclei = nucleiOf(text)
  if (nuclei.length === 0) return [{ start: 0, vowel: 0 }]
  const starts = startsOf(text, nuclei)
  return nuclei.map((nucleus, k) => ({ start: placed(starts[k] ?? 0), vowel: placed(nucleus.from) }))
}

/**
 * The syllables `word` is sung in; none for a word with no letters. A word
 * said as several ("12:30", "na-na-na") is each part's syllables in turn.
 */
export const sungSyllables = (word: string): Array<Syllable> => {
  // Each kept character's place among the alignment's tokens, as `tokensOf` counts them.
  const parts: Array<{ text: string; readonly at: number }> = []
  let token = 0
  let open: { text: string; readonly at: number } | undefined
  for (const char of spokenOf(word).toUpperCase()) {
    const label = char === " " ? -1 : (LABELS as ReadonlyArray<string>).indexOf(char)
    const letter = (char >= "A" && char <= "Z") || char === "'"
    if (char === " " || (label !== -1 && label !== BLANK)) token++
    if (!letter || label === -1) {
      open = undefined
      continue
    }
    if (open === undefined) {
      open = { text: "", at: token - 1 }
      parts.push(open)
    }
    open.text += char.toLowerCase()
  }
  // "goin'" is split as "going" is; `spokenOf` drops the apostrophe.
  const droppedG = /in['’`]\W*$/.test(word)
  return parts.flatMap((part, p) => {
    const whole = droppedG && p === parts.length - 1 && /[a-z]in$/.test(part.text) ? `${part.text}g` : part.text
    const syllables = partSyllables(whole)
    return syllables.map((syllable, k) => {
      const end = Math.min(part.text.length, syllables[k + 1]?.start ?? part.text.length)
      return {
        text: part.text.slice(syllable.start, end),
        letter: part.at + syllable.start,
        vowel: part.at + Math.min(syllable.vowel, part.text.length - 1)
      }
    })
  })
}

/** How many syllables `word` is sung in, at least one. */
export const syllableCount = (word: string): number => Math.max(1, sungSyllables(word).length)
