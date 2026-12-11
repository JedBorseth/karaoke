import { assert, describe, it } from "@effect/vitest"
import { tokensOf } from "../src/karaoke/align.ts"
import { sungSyllables, syllableCount } from "../src/karaoke/syllables.ts"

/** A word as it is split: "com-ing". */
const split = (word: string): string =>
  sungSyllables(word)
    .map((syllable) => syllable.text)
    .join("-")

describe("the syllables a word is sung in", () => {
  it("splits at the vowels, the consonants between going to the syllable they start", () => {
    assert.strictEqual(split("coming"), "co-ming")
    assert.strictEqual(split("wonderful"), "won-der-ful")
    assert.strictEqual(split("strangers"), "strang-ers")
    assert.strictEqual(split("nothing"), "no-thing")
    assert.strictEqual(split("singing"), "sing-ing")
    assert.strictEqual(split("beautiful"), "beau-ti-ful")
  })

  it("leaves a silent e unsung, at the end of a word and before an ending", () => {
    for (const word of ["love", "time", "make", "whole", "smile", "these", "tongue"]) {
      assert.strictEqual(syllableCount(word), 1, word)
    }
    assert.strictEqual(split("lovely"), "love-ly")
    assert.strictEqual(split("careless"), "care-less")
    assert.strictEqual(split("movement"), "move-ment")
    assert.strictEqual(split("loneliness"), "lone-li-ness")
    assert.strictEqual(split("forgiveness"), "for-give-ness")
    // But a word's only vowel is sung, and so is a consonant's "le".
    assert.strictEqual(syllableCount("the"), 1)
    assert.strictEqual(split("little"), "lit-tle")
    assert.strictEqual(split("troubled"), "trou-bled")
    assert.strictEqual(split("apples"), "ap-ples")
  })

  it("sings -ed and -es only where they are said", () => {
    for (const word of ["loved", "walked", "played", "times", "makes", "goes", "cried", "eyes"]) {
      assert.strictEqual(syllableCount(word), 1, word)
    }
    for (const word of ["wanted", "needed", "kisses", "changes", "places", "roses", "hundred", "naked"]) {
      assert.strictEqual(syllableCount(word), 2, word)
    }
  })

  it("knows the vowels that meet without joining", () => {
    assert.strictEqual(split("going"), "go-ing")
    assert.strictEqual(split("being"), "be-ing")
    assert.strictEqual(split("crying"), "cry-ing")
    assert.strictEqual(split("quiet"), "qui-et")
    assert.strictEqual(split("radio"), "ra-di-o")
    assert.strictEqual(split("lion"), "li-on")
    assert.strictEqual(split("idea"), "i-de-a")
    assert.strictEqual(split("happier"), "hap-pi-er")
    // And those that do.
    for (const word of ["field", "friend", "heart", "you", "queen", "guess", "voice", "their", "blue"]) {
      assert.strictEqual(syllableCount(word), 1, word)
    }
    assert.strictEqual(split("nation"), "na-tion")
    assert.strictEqual(split("million"), "mil-lion")
    assert.strictEqual(split("special"), "spe-cial")
    assert.strictEqual(split("precious"), "pre-cious")
  })

  it("sings a contraction's consonants as a syllable only after a consonant", () => {
    assert.strictEqual(split("didn't"), "did-n't")
    assert.strictEqual(split("couldn't"), "could-n't")
    assert.strictEqual(split("should've"), "should'-ve")
    assert.strictEqual(split("it'll"), "it'-ll")
    for (const word of ["don't", "can't", "I'll", "you're", "I've", "we're", "it's", "that's", "I'd", "ain't"]) {
      assert.strictEqual(syllableCount(word), 1, word)
    }
  })

  it("sings common words as people do, not as they are spelled", () => {
    assert.strictEqual(split("every"), "ev-ery")
    assert.strictEqual(split("everybody's"), "ev-ery-bo-dy's")
    assert.strictEqual(split("different"), "dif-ferent")
    assert.strictEqual(split("something"), "some-thing")
    assert.strictEqual(split("people"), "peo-ple")
    assert.strictEqual(split("maybe"), "may-be")
    assert.strictEqual(split("diamonds"), "dia-monds")
    assert.strictEqual(syllableCount("fire"), 1)
    assert.strictEqual(syllableCount("prayer"), 1)
  })

  it("takes sounds that aren't words: held vowels, hums, letters said one by one", () => {
    assert.strictEqual(syllableCount("ooh"), 1)
    assert.strictEqual(syllableCount("yeaaaah"), 1)
    assert.strictEqual(syllableCount("oooooh"), 1)
    assert.strictEqual(syllableCount("mmm"), 1)
    assert.strictEqual(syllableCount("hmm"), 1)
    assert.strictEqual(split("na-na-na"), "na-na-na")
    assert.strictEqual(split("oh-oh"), "oh-oh")
    assert.strictEqual(split("TV"), "t-v")
    // A dropped g is split as the whole word is.
    assert.strictEqual(split("goin'"), "go-in")
    assert.strictEqual(split("nothin'"), "no-thin")
  })

  it("splits a word as it is said, when that isn't how it is written", () => {
    assert.strictEqual(split("Mr."), "mis-ter")
    assert.strictEqual(split("12:30"), "twelve-thir-ty")
    assert.deepStrictEqual(sungSyllables("♪"), [])
    assert.strictEqual(syllableCount("♪"), 1)
  })

  it("says where each syllable and its vowel start among the letters the alignment hears", () => {
    assert.deepStrictEqual(sungSyllables("taking"), [
      { text: "ta", letter: 0, vowel: 1 },
      { text: "king", letter: 2, vowel: 3 }
    ])
    // The hyphens aren't letters to the model; the apostrophe is.
    assert.deepStrictEqual(
      sungSyllables("na-na").map((syllable) => syllable.letter),
      [0, 2]
    )
    assert.deepStrictEqual(sungSyllables("didn't").at(-1), { text: "n't", letter: 3, vowel: 3 })
    // "12:30" is "twelve thirty": the gap between the words is a token too.
    assert.deepStrictEqual(
      sungSyllables("12:30").map((syllable) => syllable.letter),
      [0, 7, 11]
    )
    for (const word of ["Coming", "didn't", "12:30", "na-na-na", "Mr.", "(ooh-ooh)", "rock'n'roll", "naïve", "it's,"]) {
      const letters = tokensOf(word).length
      for (const syllable of sungSyllables(word)) {
        assert.isBelow(syllable.letter, letters, word)
        assert.isBelow(syllable.vowel, letters, word)
        assert.isAtLeast(syllable.vowel, syllable.letter, word)
      }
    }
  })
})
