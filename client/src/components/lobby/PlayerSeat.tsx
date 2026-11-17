import React from 'react';
import { palette, fonts } from '../../theme/tokens';
import type { TablePalette } from '../../theme/tablePalette';

/** Статус готовности. Лобби его не отдаёт — тогда подпись статуса не рисуется. */
export type PlayerSeatStatus = 'ready' | 'not-ready';

export type PlayerSeatProps = {
  /** Палитра активной темы */
  pal: TablePalette;
  /** Показываемое имя: никнейм или id игрока */
  name: string;
  /** Подпись под именем: «Вы», «В комнате» */
  caption: string;
  /** Статус готовности; без него подпись статуса не выводится */
  status?: PlayerSeatStatus;
  /** Пустое место: приглашение занять его */
  empty?: boolean;
  /** Инициал для аватара; для пустого места — «+» */
  avatar?: string;
  /** Фон строки; по умолчанию pal.surfaceAlt */
  bg?: string;
};

/** Цвет и текст статуса; null — статуса нет, к серверу его не придумываем. */
function statusOf(pal: TablePalette, status: PlayerSeatStatus | undefined, empty?: boolean) {
  if (empty) return { color: pal.textMuted, label: '○ Свободно' };
  if (status === 'ready') return { color: palette.green, label: '✓ Готов' };
  if (status === 'not-ready') return { color: pal.textMuted, label: '○ Не готов' };
  return null;
}

/**
 * PlayerSeat — место игрока в лобби (17:34903, блок «За столом»).
 * Строка 92px r12, аватар 62×62 r15 с фиолетовой рамкой, имя 23px, подпись 14px.
 * Готовность не рисуем без данных сервера (см. комментарий в Lobby.tsx).
 */
function PlayerSeatBase({ pal, name, caption, status, empty, avatar, bg }: PlayerSeatProps) {
  const st = statusOf(pal, status, empty);
  return (
    <div
      data-seat={empty ? 'empty' : 'taken'}
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 16,
        minHeight: 92,
        padding: '0 14px',
        boxSizing: 'border-box',
        borderRadius: 12,
        background: bg ?? pal.surfaceAlt,
        border: `1px solid ${empty ? pal.border : pal.accent}`,
        opacity: empty ? 0.7 : 1,
      }}
    >
      {/* Аватар 62×62 r15: буква имени — игроки аватары не загружают */}
      <div
        aria-hidden="true"
        style={{
          width: 62,
          height: 62,
          flex: '0 0 62px',
          borderRadius: 15,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          background: empty ? 'transparent' : pal.surface,
          border: `1px solid ${pal.accent}`,
          fontFamily: fonts.display,
          fontSize: 26,
          fontWeight: 700,
          color: empty ? pal.textMuted : pal.text,
        }}
      >
        {avatar ?? (empty ? '+' : name.slice(0, 1).toUpperCase())}
      </div>

      <div style={{ minWidth: 0, flex: 1, overflow: 'hidden' }}>
        <div
          style={{
            fontFamily: fonts.body,
            fontSize: 23,
            fontWeight: 800,
            lineHeight: '28.75px',
            color: empty ? pal.textMuted : pal.text,
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
          }}
        >
          {name}
        </div>
        <div
          style={{
            fontFamily: fonts.body,
            fontSize: 14,
            fontWeight: 500,
            lineHeight: '17.5px',
            color: pal.textMuted,
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
          }}
        >
          {caption}
        </div>
      </div>

      {st ? (
        <div style={{ fontFamily: fonts.body, fontSize: 16, fontWeight: 800, color: st.color, whiteSpace: 'nowrap' }}>
          {st.label}
        </div>
      ) : null}
    </div>
  );
}

export default React.memo(PlayerSeatBase);
