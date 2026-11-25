import React, { useEffect, useRef } from 'react';
import type { LogEntry } from '../../../../shared/types/game.types';
import './ActionLog.css';

interface ActionLogProps {
  entries: LogEntry[];
}

// Running feed of what happened at the table; newest entry at the bottom, kept in view
const ActionLog: React.FC<ActionLogProps> = ({ entries }) => {
  const listRef = useRef<HTMLDivElement>(null);
  const lastId = entries[entries.length - 1]?.id;

  useEffect(() => {
    const list = listRef.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [lastId]);

  return (
    <aside className="action-log" aria-label="Action log">
      <h3>Action log</h3>
      <div className="action-log-entries" ref={listRef} role="log">
        {entries.map((entry) => (
          <div key={entry.id} className={`log-entry log-${entry.kind}`}>
            {entry.text}
          </div>
        ))}
      </div>
    </aside>
  );
};

export default ActionLog;
