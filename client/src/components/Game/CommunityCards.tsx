import React from 'react';
import Card from '../shared/Card';
import './CommunityCards.css';

interface CommunityCardsProps {
  cards: string[];
  // Cards of the winning hand; when given, the other board cards are dimmed
  winningCards?: Set<string>;
}

const CommunityCards: React.FC<CommunityCardsProps> = ({ cards, winningCards }) => {
  const emphasis = (card: string) =>
    winningCards && winningCards.size > 0 ? (winningCards.has(card) ? 'win' : 'dim') : undefined;
  return (
    <div className="community-cards">
      <h3>Community Cards</h3>
      <div className="cards-display">
        {cards.map((card, i) => (
          <Card key={i} value={card} emphasis={emphasis(card)} />
        ))}
        {cards.length < 5 &&
          Array.from({ length: 5 - cards.length }).map((_, i) => (
            <div key={`empty-${i}`} className="card-placeholder">
              <div className="card-back"></div>
            </div>
          ))}
      </div>
    </div>
  );
};

export default CommunityCards;
