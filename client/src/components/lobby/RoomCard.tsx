import React from 'react';
import { Box, Chip, Typography } from '@mui/material';
import type { LobbyRoom } from '../../types/socket';
import { fonts } from '../../theme/tokens';
import type { TablePalette } from '../../theme/tablePalette';
import { StoneButton } from '../ui';

export type RoomCardProps = {
  /** Палитра активной темы */
  pal: TablePalette;
  /** Комната из REST /api/lobby/rooms */
  room: LobbyRoom;
  /** Свой id: чтобы не предлагать вход в комнату, где уже состоишь */
  mePlayerId: string;
  /** Идёт запрос — кнопки блокируются */
  busy?: boolean;
  /** Минимум игроков для старта */
  minPlayers: number;
  /** Фон строки (активная тема) */
  bg?: string;
  onJoin: (roomId: string) => void;
  onStart: (room: LobbyRoom) => void;
};

/**
 * RoomCard — строка комнаты в списке лобби (адаптация «Места игрока» 17:34903).
 * Готовность игроков и настройки партии не рисуем: lobbyStore их не хранит
 * (см. комментарий в Lobby.tsx). Членство и счётчики — фактические.
 */
function RoomCardBase({ pal, room, mePlayerId, busy, minPlayers, bg, onJoin, onStart }: RoomCardProps) {
  const isMember = room.players.includes(mePlayerId);
  const canStart = room.players.length >= minPlayers && room.status === 'waiting';
  return (
    <Box
      data-testid="lobby-room-row"
      data-room-id={room.id}
      sx={{
        display: 'flex',
        alignItems: 'center',
        gap: 2,
        flexWrap: 'wrap',
        minHeight: 92,
        padding: '12px 14px',
        boxSizing: 'border-box',
        borderRadius: '12px',
        background: bg ?? pal.surfaceAlt,
        border: `1px solid ${pal.accent}`,
        overflow: 'hidden',
      }}
    >
      <Box sx={{ minWidth: 0, flex: '1 1 200px', overflow: 'hidden' }}>
        <Typography
          sx={{
            fontFamily: fonts.body,
            fontSize: 23,
            fontWeight: 800,
            lineHeight: '28.75px',
            color: pal.text,
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
          }}
        >
          {room.name}
        </Typography>
        <Typography sx={{ fontFamily: fonts.body, fontSize: 14, fontWeight: 500, color: pal.textMuted }}>
          Игроки {room.players.length}/{room.maxPlayers} · {room.status === 'waiting' ? 'ожидание' : 'идёт игра'}
        </Typography>
      </Box>
      {isMember ? (
        <Chip
          label="Вы в комнате"
          size="small"
          data-testid="room-joined-badge"
          sx={{ bgcolor: pal.accent, color: pal.cardFace, fontFamily: fonts.body, fontWeight: 800 }}
        />
      ) : (
        <StoneButton variant="ghost" onClick={() => onJoin(room.id)} disabled={busy}>
          Войти
        </StoneButton>
      )}
      <StoneButton
        variant="stone"
        onClick={() => onStart(room)}
        disabled={busy || !isMember || !canStart}
        hint={!isMember ? 'сначала войдите в комнату' : canStart ? undefined : `нужно от ${minPlayers}`}
      >
        Начать игру
      </StoneButton>
    </Box>
  );
}

/** Строка перерисовывается только при смене комнаты или темы. */
export default React.memo(RoomCardBase);
