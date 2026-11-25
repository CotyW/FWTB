const SUIT_SYMBOLS: Record<string, string> = {
  hearts: '♥',
  diamonds: '♦',
  clubs: '♣',
  spades: '♠'
};

// Display string sent to clients and used in the action log, e.g. "A♠" or "10♥"
export const formatCard = (card: any): string => {
  if (!card) return '';
  const suit = SUIT_SYMBOLS[card.suit] || card.suit || '';
  // The hand solver reports the low ace of a wheel (A-2-3-4-5) as rank "1"
  const rank = card.rank === '1' ? 'A' : card.rank ?? '';
  return `${rank}${suit}`;
};
