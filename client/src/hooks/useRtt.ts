/**
 * Хук измеренного RTT до сервера.
 * Как на Home: OPTIONS /api/health каждые 10 с, значение реальное, не зашитое.
 * null — последняя проба не прошла («Нет связи»).
 */
import { useEffect, useState } from 'react';
import { api } from '../api';

export function useRtt(): number | null {
  const [rtt, setRtt] = useState<number | null>(null);
  useEffect(() => {
    let alive = true;
    const probe = () => {
      const started = performance.now();
      api
        .options('/health', { timeout: 8000 })
        .then(() => {
          if (alive) setRtt(Math.max(1, Math.round(performance.now() - started)));
        })
        .catch(() => {
          if (alive) setRtt(null);
        });
    };
    probe();
    const timer = window.setInterval(probe, 10000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, []);
  return rtt;
}
