// A service's nickname: a short label for it, shown where its full name wouldn't fit well (the dashboard's list of what
// counts, and the corner of each service's card). It can be set by hand; until it is, it's worked out from the name.
//
// The dashboard's editor (public/app.ts) and the iOS app (ios/ServerMonitor/Core/Format.swift) work out the same
// default, to show what a blank nickname will become: change them together.

export const MAX_NICKNAME_LENGTH = 20;

const SINGLE_WORD_LETTERS = 3;

// The first letter of each word, in capitals ("Plex Media Server" is "PMS"); for a name of one word, its first 3
// letters as they are written ("PostgreSQL" is "Pos"). A word is a run of letters and digits, so "Web-App" is two.
export function defaultNickname(name: string): string {
  const words = name.match(/[\p{L}\p{N}]+/gu) ?? [];
  if (words.length === 0) return Array.from(name.trim()).slice(0, SINGLE_WORD_LETTERS).join(''); // nothing but symbols
  if (words.length === 1) return Array.from(words[0]).slice(0, SINGLE_WORD_LETTERS).join('');
  return words.map((word) => Array.from(word)[0]).join('').toUpperCase();
}

// What to call a service: its own nickname if it has one.
export function nicknameOf(app: { name: string; nickname: string | null }): string {
  return app.nickname ?? defaultNickname(app.name);
}
