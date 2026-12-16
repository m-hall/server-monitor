// The symbols a service can be given, for its card to show when it has no app icon, or when its icon looks too much
// like another's. They are drawn as outlines on a 24 by 24 grid (like the buttons' icons), so they take the colour of the
// text and follow the light and dark themes. This file is data only: the server reads the ids to check what a config
// file says, and the dashboard reads the drawings, so it must use nothing from Node or the browser.

export interface SymbolDrawing {
  label: string; // the tooltip, and what a screen reader says
  paths: string[]; // SVG path data
}

export const SYMBOLS: Record<string, SymbolDrawing> = {
  server: { label: 'Server', paths: ['M4 4h16v6H4z', 'M4 14h16v6H4z', 'M8 7h.01', 'M8 17h.01'] },
  database: {
    label: 'Database',
    paths: ['M4 6c0-1.7 3.6-3 8-3s8 1.3 8 3-3.6 3-8 3-8-1.3-8-3z', 'M4 6v12c0 1.7 3.6 3 8 3s8-1.3 8-3V6', 'M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3'],
  },
  globe: {
    label: 'Web',
    paths: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', 'M3 12h18', 'M12 3c2.5 2.5 3.8 5.5 3.8 9S14.5 18.5 12 21c-2.5-2.5-3.8-5.5-3.8-9S9.5 5.5 12 3z'],
  },
  cloud: { label: 'Cloud', paths: ['M7 18h10a4 4 0 0 0 .5-7.97A6 6 0 0 0 6 9.5 4.3 4.3 0 0 0 7 18z'] },
  media: { label: 'Video', paths: ['M3 5h18v14H3z', 'M10 9.5v5l4.5-2.5z'] },
  music: { label: 'Music', paths: ['M9 18V5l11-2v13', 'M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0z', 'M20 16a3 3 0 1 1-6 0 3 3 0 0 1 6 0z'] },
  photo: { label: 'Photos', paths: ['M3 8h4l2-3h6l2 3h4v12H3z', 'M12 11a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7z'] },
  download: { label: 'Downloads', paths: ['M12 4v11', 'M7 11l5 5 5-5', 'M4 20h16'] },
  terminal: { label: 'Terminal', paths: ['M3 4h18v16H3z', 'M7 9l3 3-3 3', 'M12 15h5'] },
  code: { label: 'Code', paths: ['M8 7l-5 5 5 5', 'M16 7l5 5-5 5', 'M14 4l-4 16'] },
  shield: { label: 'Security', paths: ['M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z'] },
  key: {
    label: 'Passwords',
    paths: ['M15 3a6 6 0 0 0-5.7 7.8L3 17v4h4v-2h2v-2h2l2.2-2.2A6 6 0 1 0 15 3z', 'M16 8h.01'],
  },
  mail: { label: 'Mail', paths: ['M3 5h18v14H3z', 'M3 6l9 7 9-7'] },
  chat: { label: 'Chat', paths: ['M4 4h16v12H9l-5 4z'] },
  calendar: { label: 'Calendar', paths: ['M4 5h16v15H4z', 'M4 10h16', 'M8 3v4', 'M16 3v4'] },
  clock: { label: 'Schedule', paths: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', 'M12 7v5l3 2'] },
  home: { label: 'Home', paths: ['M3 11l9-8 9 8', 'M5 10v10h5v-6h4v6h5V10'] },
  chip: {
    label: 'Processor',
    paths: ['M7 7h10v10H7z', 'M10 10h4v4h-4z', 'M10 3v4', 'M14 3v4', 'M10 17v4', 'M14 17v4', 'M3 10h4', 'M3 14h4', 'M17 10h4', 'M17 14h4'],
  },
  wifi: { label: 'Network', paths: ['M2 9a15 15 0 0 1 20 0', 'M5.5 12.5a10 10 0 0 1 13 0', 'M9 16a5 5 0 0 1 6 0', 'M12 20h.01'] },
  folder: { label: 'Files', paths: ['M3 6h6l2 2h10v12H3z'] },
  game: {
    label: 'Games',
    paths: ['M6 8h12a4 4 0 0 1 4 4v1a3 3 0 0 1-5.2 2L15 13H9l-1.8 2A3 3 0 0 1 2 13v-1a4 4 0 0 1 4-4z', 'M7 10.5v3', 'M5.5 12h3', 'M16 11h.01', 'M18 13h.01'],
  },
  bolt: { label: 'Power', paths: ['M13 2L4 14h7l-1 8 9-12h-7z'] },
  bell: { label: 'Alerts', paths: ['M6 16v-5a6 6 0 0 1 12 0v5l2 2H4z', 'M10 21h4'] },
  heart: { label: 'Favourite', paths: ['M12 20S3 14.5 3 8.5A4.5 4.5 0 0 1 12 6a4.5 4.5 0 0 1 9 2.5C21 14.5 12 20 12 20z'] },
  star: { label: 'Star', paths: ['M12 3l2.8 5.7 6.2.9-4.5 4.4 1 6.2-5.5-3-5.5 3 1-6.2L3 9.6l6.2-.9z'] },
  box: { label: 'Package', paths: ['M3 7.5L12 3l9 4.5v9L12 21l-9-4.5z', 'M3 7.5l9 4.5 9-4.5', 'M12 12v9'] },
  printer: { label: 'Printing', paths: ['M7 9V3h10v6', 'M7 17H4V9h16v8h-3', 'M7 14h10v7H7z'] },
  cart: { label: 'Shop', paths: ['M3 4h3l2.5 11h10L21 7H7', 'M9 20h.01', 'M18 20h.01'] },
  sync: { label: 'Backup and sync', paths: ['M20 12a8 8 0 0 0-14-5', 'M4 4v4h4', 'M4 12a8 8 0 0 0 14 5', 'M20 20v-4h-4'] },
  bulb: {
    label: 'Smart home',
    paths: ['M9 18h6', 'M10 21h4', 'M12 3a6 6 0 0 0-3.5 10.9c.6.5 1 1.2 1 2.1h5c0-.9.4-1.6 1-2.1A6 6 0 0 0 12 3z'],
  },
  book: { label: 'Books', paths: ['M4 4h6a2 2 0 0 1 2 2v14a2 2 0 0 0-2-2H4z', 'M20 4h-6a2 2 0 0 0-2 2v14a2 2 0 0 1 2-2h6z'] },
  notes: { label: 'Notes', paths: ['M5 3h14v18H5z', 'M8 8h8', 'M8 12h8', 'M8 16h5'] },
};

// The same for drives. Which one a drive gets, when none is chosen, is worked out from what the Mac says about it (see
// autoDiskSymbol() in src/limits.ts); "disk" is the usual one.
export const DISK_SYMBOLS: Record<string, SymbolDrawing> = {
  disk: {
    label: 'Hard disk',
    paths: ['M3 7a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z', 'M3 14h18', 'M7 16.5h.01', 'M11 16.5h4'],
  },
  ssd: { label: 'SSD', paths: ['M4 6h16v12H4z', 'M8 10h4v4H8z', 'M15 10h2', 'M15 14h2'] },
  external: {
    label: 'External drive',
    paths: ['M6 3h12a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z', 'M8 7h8', 'M9.5 17.5h5'],
  },
  usb: { label: 'USB stick', paths: ['M9 2h6v6H9z', 'M7 8h10v14H7z', 'M10.5 4.5h.01', 'M13.5 4.5h.01'] },
  disc: {
    label: 'CD / DVD',
    paths: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', 'M12 9.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5z', 'M6.2 8.5A6.5 6.5 0 0 1 10 5.4'],
  },
  raid: { label: 'RAID set', paths: ['M3 4h8v16H3z', 'M13 4h8v16h-8z', 'M5.5 17h3', 'M15.5 17h3', 'M7 7.5h.01', 'M17 7.5h.01'] },
};
