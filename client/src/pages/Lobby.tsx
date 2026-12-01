/**
 * Лобби по кадру Figma 17:34903 «Радужная · Лобби» (1920×1080).
 * Логика сетевых запросов и разметка разделены: здесь REST-вызовы /api/lobby/*
 * и POST /api/game, состояние и ошибки; строки мест — components/lobby/.
 *
 * Почему здесь нет socket-событий: комнаты лобби живут в server/src/lobbyStore.ts,
 * а игры — в server/src/gameStore.ts. Это РАЗНЫЕ хранилища, поля gameId у комнаты
 * нет, поэтому join_game по id комнаты дал бы GAME_NOT_FOUND:
 *   - членство в комнате — REST /api/lobby/*;
 *   - запуск игры — POST /api/game и переход в /room/:gameId;
 *   - вся работа с игрой через сокеты — на странице GameRoom.
 *
 * Чего в этом экране НАМЕРЕННО нет (рисовать заглушки за данные нельзя):
 *   - готовность игроков («✓ Готов» из макета) — lobbyStore её не хранит;
 *   - настройки партии (количество игроков, наборы карт, цель победы,
 *     лимит руки) — routes/lobby.ts их не принимает и gameStore не читает.
 * Блок «Правила комнаты» показан с честной пометкой о неподдерживаемых полях.
 * Кнопка макета «Готов» заменена реальным действием «Начать игру».
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Box, TextField, Typography } from '@mui/material';
import { Link, useNavigate } from 'react-router-dom';
import type { CreateGameResponse, LobbyRoom } from '../types/socket';
import { getKnownNicknames, getNickname, getPlayerId, rememberNickname, setNickname } from '../utils/identity';
import { getServerOrigin } from '../utils/serverOrigin';
import { fonts, homeDark, homeMenu, palette } from '../theme/tokens';
import { usePalette } from '../hooks/usePalette';
import { useThemeMode } from '../hooks/useThemeMode';
import { useRtt } from '../hooks/useRtt';
import { StoneButton } from '../components/ui';
import PlayerSeat from '../components/lobby/PlayerSeat';
import RoomCard from '../components/lobby/RoomCard';
import woodTable from '../assets/home/wood-table.png';

/** Сколько игроков минимум нужно, чтобы создать игру в gameStore. */
const MIN_PLAYERS = 2;
const MAX_PLAYERS = 8;

/** Интервал обновления списка комнат, мс. */
const ROOMS_POLL_MS = 1500;

/** Радужная лессировка дерева (слои 17:34900/17:35026) — как на Home. */
const glaze = `linear-gradient(90deg, ${homeMenu.rainbow.join(', ')})`;

/** Обводка аватара и рамок мест: #9951ce из макета. */
const LILAC = palette.atlasLilac;
const VIOLET = palette.atlasViolet;

type LobbyRoomWithOwner = LobbyRoom & { ownerId: string };
type LobbyStartResponse = LobbyRoomWithOwner & { gameId: string };

export default function LobbyPage() {
  const pal = usePalette();
  const { mode, setMode } = useThemeMode();
  const dark = mode === 'dark';
  const rtt = useRtt();

  const [rooms, setRooms] = useState<LobbyRoomWithOwner[]>([]);
  const [roomName, setRoomName] = useState('');
  const [nicknameInput, setNicknameInput] = useState<string>(() => getNickname());
  const [joinedRoom, setJoinedRoom] = useState<string | null>(null);
  const joinedRoomRef = useRef<string | null>(null);
  const roomsRequestId = useRef(0);
  const [createdGameId, setCreatedGameId] = useState<string | null>(null);
  const [waitingGameId, setWaitingGameId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const playerId = useRef<string>(getPlayerId());
  const navigate = useNavigate();

  /** Список комнат — единственный периодический запрос, чтобы видеть новых игроков. */
  const selectRoom = (roomId: string | null) => {
    joinedRoomRef.current = roomId;
    roomsRequestId.current += 1;
    setJoinedRoom(roomId);
  };

  /** Список комнат обновляется периодически, чтобы видеть новых игроков. */
  const fetchRooms = useCallback(async () => {
    const requestId = ++roomsRequestId.current;
    try {
      const res = await fetch(`${getServerOrigin()}/api/lobby/rooms`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (requestId !== roomsRequestId.current) return;
      const nextRooms = Array.isArray(data) ? (data as LobbyRoomWithOwner[]) : [];
      setRooms(nextRooms);
      const selectedRoomId = joinedRoomRef.current;
      const currentRoom = nextRooms.find((room) => room.id === selectedRoomId);
      if (selectedRoomId && !currentRoom) selectRoom(null);
      if (currentRoom?.status === 'in_progress' && currentRoom.gameId) navigate(`/room/${currentRoom.gameId}`);
    } catch {
      if (requestId === roomsRequestId.current) {
        setError('Не удалось обновить список комнат — проверьте соединение с сервером');
      }
    }
  }, [navigate]);

  useEffect(() => {
    void fetchRooms();
    const timer = window.setInterval(() => void fetchRooms(), ROOMS_POLL_MS);
    return () => window.clearInterval(timer);
  }, [fetchRooms]);

  const createRoom = async () => {
    if (!roomName.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`${getServerOrigin()}/api/lobby/create`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: roomName.trim(), maxPlayers: MAX_PLAYERS, playerId: playerId.current }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setError(data?.code === 'invalid_room_capacity' ? 'Вместимость комнаты должна быть от 2 до 8 игроков' : data?.error || 'Не удалось создать комнату');
        return;
      }
      const created = (await res.json()) as LobbyRoomWithOwner;
      setRoomName('');
      selectRoom(created.id);
      await fetchRooms();
    } catch {
      setError('Не удалось создать комнату — сервер недоступен');
    } finally {
      setBusy(false);
    }
  };

  /** Вход в комнату: никнейм сохраняем локально, членство — через REST. */
  const joinRoom = useCallback(
    async (roomId: string) => {
      setBusy(true);
      setError(null);
      try {
        const nick = nicknameInput.trim() || 'Игрок';
        setNickname(nick);
        rememberNickname(playerId.current, nick);
        const res = await fetch(`${getServerOrigin()}/api/lobby/join`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ roomId, playerId: playerId.current }),
        });
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          const messages: Record<string, string> = {
            room_full: 'Комната заполнена',
            room_already_started: 'Партия уже началась, войти нельзя',
            room_not_found: 'Комната больше не существует',
          };
          setError(messages[data?.code] || data?.error || 'Не удалось войти в комнату');
          return;
        }
        selectRoom(roomId);
        setWaitingGameId(null);
        await fetchRooms();
      } catch {
        setError('Не удалось войти в комнату — сервер недоступен');
      } finally {
        setBusy(false);
      }
    },
    [fetchRooms, nicknameInput]
  );

  const leaveRoom = useCallback(async () => {
    if (!joinedRoom) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`${getServerOrigin()}/api/lobby/leave`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roomId: joinedRoom, playerId: playerId.current }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setError(data?.error || 'Не удалось покинуть комнату');
        return;
      }
      selectRoom(null);
      await fetchRooms();
    } catch {
      setError('Не удалось покинуть комнату — сервер недоступен');
    } finally {
      setBusy(false);
    }
  }, [fetchRooms, joinedRoom]);

  /**
   * Запуск: создаём игру в gameStore для всех игроков комнаты и переходим в неё.
   * Старого события start_game на сервере нет — игра начинается созданием.
   */
  const startGame = useCallback(
    async (room: LobbyRoom) => {
      const roomWithOwner = room as LobbyRoomWithOwner;
      if (room.status !== 'waiting') {
        setError('Эта комната уже запущена');
        return;
      }
      if (roomWithOwner.ownerId !== playerId.current) {
        setError('Начать игру может только хозяин комнаты');
        return;
      }
      if (!room.players.includes(playerId.current)) {
        setError('Начать игру может только участник комнаты');
        return;
      }
      if (room.players.length < MIN_PLAYERS) {
        setError(`Нужно минимум ${MIN_PLAYERS} игрока в комнате. Сейчас: ${room.players.length}`);
        return;
      }
      setBusy(true);
      setWaitingGameId(room.id);
      setError(null);
      try {
        const res = await fetch(`${getServerOrigin()}/api/game`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ruleset: 'playtest_mvp', players: room.players.map((id) => ({ id })) }),
        });
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          setError(data?.message || 'Не удалось создать игру на сервере');
          return;
        }
        const game = (await res.json()) as CreateGameResponse;
        const started = await fetch(`${getServerOrigin()}/api/lobby/start`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ roomId: room.id, playerId: playerId.current, gameId: game.id }),
        });
        if (!started.ok) {
          const data = await started.json().catch(() => ({}));
          setError(data?.code === 'owner_required' ? 'Начать игру может только хозяин комнаты' : data?.error || 'Не удалось запустить комнату. Игра не открыта.');
          await fetchRooms();
          return;
        }
        const startedRoom = (await started.json()) as LobbyStartResponse;
        if (!startedRoom.gameId) {
          setError('Сервер не вернул идентификатор запущенной игры');
          await fetchRooms();
          return;
        }
        setCreatedGameId(startedRoom.gameId);
        navigate(`/room/${startedRoom.gameId}`);
      } catch {
        setError('Не удалось начать игру — сервер недоступен');
      } finally {
        setWaitingGameId(null);
        setBusy(false);
      }
    },
    [fetchRooms, navigate]
  );

  const shareLink = createdGameId ? `${window.location.origin}/room/${createdGameId}` : '';

  /** Комната, в которую я вошёл на этом экране; она задаёт контент «За столом». */
  const myRoom = rooms.find((r) => r.id === joinedRoom) ?? null;
  const nicknames = getKnownNicknames();
  /** Пустые места рисуем по фактической вместимости (до восьми). */
  const seats = myRoom ? Math.min(Math.max(myRoom.maxPlayers, myRoom.players.length), MAX_PLAYERS) : 0;

  /** Цвета сцены по режиму темы: значения кадра 17:34903 или тёмный вариант Home. */
  const scene = {
    ink: dark ? homeDark.ink : palette.atlasInk,
    muted: dark ? homeDark.muted : palette.atlasMuted,
    violet: dark ? homeDark.violet : VIOLET,
    dim: homeDark.dim,
    rivetBg: dark ? homeDark.rivetBg : 'linear-gradient(135deg, #ffffff, #ead6a3)',
    rivetBorder: dark ? homeDark.rivetBorder : homeMenu.rivetEdge,
  };

  return (
    <Box sx={{ width: '100%', minWidth: 0 }}>
      {/* ── Сцена: дерево + лессировка (17:35027/17:35026) ── */}
      <Box sx={{ position: 'relative', overflow: 'hidden', minHeight: 'calc(100vh - 168px)' }}>
        <img
          src={woodTable}
          alt=""
          style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover' }}
        />
        <div style={{ position: 'absolute', inset: 0, background: glaze, opacity: dark ? 0.3 : 0.9 }} />
        {dark && <div style={{ position: 'absolute', inset: 0, background: scene.dim }} />}

        {/* ── Стол: борт (17:35025) → кромка (17:35024) → сукно (17:35023) ── */}
        <div
          style={{
            position: 'absolute',
            left: 24,
            right: 24,
            top: 10,
            bottom: 10,
            borderRadius: homeMenu.boardRadius,
            background: dark
              ? homeDark.boardBg
              : `linear-gradient(111.44deg, ${homeMenu.rainbow.map((c, i) => `${c} ${i * 20}%`).join(', ')})`,
            border: `3px solid ${dark ? homeDark.boardBorder : homeMenu.boardEdge}`,
            boxSizing: 'border-box',
            boxShadow: `${dark ? homeDark.boardShadow : homeMenu.boardShadow}, ${dark ? homeDark.boardInset : homeMenu.boardInset}`,
          }}
        />
        <div
          style={{
            position: 'absolute',
            left: 38,
            right: 38,
            top: 24,
            bottom: 24,
            borderRadius: homeMenu.inlayRadius,
            background: dark ? homeDark.inlayBg : palette.atlasInlay,
            border: `2px solid ${dark ? homeDark.inlayBorder : LILAC}`,
            boxSizing: 'border-box',
          }}
        />
        <Box
          sx={{
            position: 'relative',
            margin: { xs: '12px 16px', md: '24px 36px' },
            padding: { xs: '12px', md: '20px 24px' },
            borderRadius: `${homeMenu.feltRadius}px`,
            background: dark
              ? homeDark.feltBg
              : `linear-gradient(115.37deg, ${homeMenu.feltTop}, ${homeMenu.feltBottom})`,
            border: `3px solid ${dark ? homeDark.feltBorder : homeMenu.feltEdge}`,
            boxSizing: 'border-box',
            boxShadow: dark ? homeDark.feltShadow : homeMenu.feltInset,
            fontFamily: fonts.body,
            color: scene.ink,
          }}
        >
          {/* ── Верхняя панель (17:34908): марка, профиль, плашка темы ── */}
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 3, flexWrap: 'wrap' }}>
            <Box sx={{ minWidth: 0 }}>
              <Typography sx={{ fontFamily: fonts.display, fontWeight: 700, fontSize: 34, lineHeight: '42.5px', color: scene.ink }}>
                Неудержимые единорожки
              </Typography>
              <Typography sx={{ fontWeight: 500, fontSize: 12, lineHeight: '15px', letterSpacing: '1.4px', color: scene.violet }}>
                КОМНАТА СЕРАФИНЫ · ПОДГОТОВКА ПАРТИИ
              </Typography>
            </Box>
            <Box sx={{ flex: 1 }} />
            <TextField
              label="Никнейм"
              value={nicknameInput}
              onChange={(e) => setNicknameInput(e.target.value)}
              size="small"
              sx={{ width: 200, bgcolor: 'transparent' }}
            />
            <Typography sx={{ fontWeight: 800, fontSize: 18, lineHeight: '22.5px', color: scene.ink, whiteSpace: 'nowrap' }}>
              {nicknameInput.trim() || 'Игрок'} · в сети
            </Typography>
            {/* Плашка темы (17:34913): чипы 138×36 r20 — как на Home */}
            <Box
              sx={{
                display: 'flex',
                alignItems: 'center',
                p: '5px',
                gap: '4px',
                borderRadius: '24px',
                bgcolor: dark ? homeDark.pillBg : homeMenu.pillBg,
                boxShadow: dark ? homeDark.pillShadow : '0 2px 8px rgba(84, 67, 43, 0.18)',
              }}
            >
              <Box
                onClick={() => setMode('dark')}
                data-testid="lobby-theme-dark"
                sx={{
                  width: 138,
                  height: 36,
                  borderRadius: `${homeMenu.themeOptionRadius}px`,
                  bgcolor: dark ? homeDark.pillActiveDark : homeMenu.pillBg,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  cursor: 'pointer',
                }}
              >
                <Typography sx={{ fontWeight: 800, fontSize: 15, lineHeight: '18.75px', color: dark ? palette.atlasCream : scene.muted }}>
                  ☾ Мрачная
                </Typography>
              </Box>
              <Box
                onClick={() => setMode('rainbow')}
                data-testid="lobby-theme-rainbow"
                sx={{
                  width: 138,
                  height: 36,
                  borderRadius: `${homeMenu.themeOptionRadius}px`,
                  background: dark ? homeDark.pillInactive : `linear-gradient(90deg, ${homeMenu.rainbow.join(', ')})`,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  cursor: 'pointer',
                }}
              >
                <Typography sx={{ fontWeight: 800, fontSize: 15, lineHeight: '18.75px', color: dark ? scene.ink : palette.atlasInk }}>
                  ✦ Радужная
                </Typography>
              </Box>
            </Box>
          </Box>

          {/* ── Заголовок комнаты (17:34918) ── */}
          <Box sx={{ mt: { xs: '16px', md: '14px' }, display: 'flex', alignItems: 'flex-end', gap: 3, flexWrap: 'wrap' }}>
            <Box sx={{ minWidth: 0, flex: '1 1 320px' }}>
              <Typography sx={{ fontFamily: fonts.display, fontWeight: 700, fontSize: { xs: 34, md: 48 }, lineHeight: { xs: '44px', md: '60px' }, color: scene.ink }}>
                Соберите компанию. Потеряйте доверие.
              </Typography>
              <Typography sx={{ mt: '6px', fontWeight: 500, fontSize: 18, lineHeight: '22.5px', color: scene.muted }}>
                Настройте партию и дождитесь готовности друзей.
              </Typography>
            </Box>
            <Link
              to="/"
              style={{
                fontFamily: fonts.body,
                fontWeight: 800,
                fontSize: 18,
                lineHeight: '22.5px',
                color: scene.violet,
                textDecoration: 'none',
                whiteSpace: 'nowrap',
              }}
            >
              ← Главное меню
            </Link>
          </Box>

          {/* ── Две колонны: «За столом» (17:34923) и «Комнаты» + «Правила» (17:34951) ── */}
          <Box sx={{
            mt: { xs: '24px', md: '20px' },
            display: 'grid',
            gridTemplateColumns: { xs: 'minmax(0, 1fr)', md: 'minmax(0, 1fr) minmax(0, 1fr) minmax(0, 1.2fr)' },
            gap: { xs: 2, md: 4 },
            alignItems: 'start',
          }}>
            {/* Левая колонна: места игроков — только фактический состав */}
            <Box sx={{ flex: '1 1 340px', minWidth: 0 }}>
              <Box sx={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', flexWrap: 'wrap' }}>
                <Typography sx={{ fontFamily: fonts.display, fontWeight: 700, fontSize: 32, lineHeight: '40px', color: scene.ink }}>
                  За столом
                </Typography>
                <Typography sx={{ fontWeight: 800, fontSize: 18, lineHeight: '22.5px', color: scene.violet }}>
                {myRoom ? `${myRoom.players.length}/${myRoom.maxPlayers} игроков` : '—'}
                </Typography>
              </Box>
              <Box sx={{ mt: '16px', display: 'flex', flexDirection: 'column', gap: '16px' }}>
                {!myRoom && (
                  <Typography sx={{ fontWeight: 500, fontSize: 16, lineHeight: '20px', color: scene.muted }}>
                    Войдите в комнату справа — её места появятся здесь.
                  </Typography>
                )}
                {myRoom &&
                  Array.from({ length: seats }, (_, i) => {
                    const pid = myRoom.players[i];
                    if (!pid) {
                      return <PlayerSeat key={`empty-${i}`} pal={pal} bg={dark ? pal.surfaceAlt : '#f1e6f2'} name="Свободное место" caption="Ждём игрока" empty />;
                    }
                    const isMe = pid === playerId.current;
                    const name = nicknames[pid] || (isMe ? nicknameInput.trim() || 'Вы' : `Игрок ${pid.slice(0, 6)}`);
                    return <PlayerSeat key={pid} pal={pal} bg={dark ? pal.surfaceAlt : '#f1e6f2'} name={name} caption={isMe ? 'Вы' : 'В комнате'} />;
                  })}
              </Box>
            </Box>

            {/* Правая колонна: список комнат (реальные действия) + честный блок правил */}


              <Box sx={{ pt: '4px', flex: '0 0 auto' }}>
                <Box sx={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', flexWrap: 'wrap' }}>
                  <Typography sx={{ fontFamily: fonts.display, fontWeight: 700, fontSize: 32, lineHeight: '40px', color: scene.ink }}>
                    Правила комнаты
                  </Typography>
                  <Typography sx={{ fontWeight: 500, fontSize: 13, lineHeight: '16.25px', color: scene.violet }}>
                    Меняет хозяйка комнаты
                  </Typography>
                </Box>
                <Alert
                  severity="info"
                  variant="outlined"
                  data-testid="lobby-rules-unsupported"
                  sx={{ mt: '16px', maxWidth: 560, borderRadius: '9px' }}
                >
                  Настройки партии (количество игроков, наборы карт, цель победы, лимит руки)
                  появятся, когда сервер начнёт их хранить — сейчас lobby API их не поддерживает,
                  поэтому показывать переключатели нельзя.
                </Alert>
              </Box>

            <Box sx={{ flex: '1.2 1 420px', minWidth: 0, display: 'flex', flexDirection: 'column', gap: '24px' }}>
              <Box>
                <Box sx={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', flexWrap: 'wrap' }}>
                  <Typography sx={{ fontFamily: fonts.display, fontWeight: 700, fontSize: 32, lineHeight: '40px', color: scene.ink }}>
                    Комнаты
                  </Typography>
                  <Typography sx={{ fontWeight: 800, fontSize: 18, lineHeight: '22.5px', color: scene.violet }}>
                    {rooms.length} {rooms.length === 1 ? 'комната' : 'комнат'}
                  </Typography>
                </Box>
                <Box sx={{ mt: '12px', display: 'flex', gap: 1.5, flexWrap: 'wrap' }}>
                  <TextField
                    label="Название новой комнаты"
                    value={roomName}
                    onChange={(e) => setRoomName(e.target.value)}
                    size="small"
                    sx={{ width: 240, bgcolor: 'transparent' }}
                  />
                  <StoneButton variant="primary" onClick={() => void createRoom()} disabled={busy || !roomName.trim()}>
                    Создать комнату
                  </StoneButton>
                </Box>
                <Box
                  data-testid="lobby-room-list"
                  sx={{
                    mt: '12px',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '12px',
                    maxHeight: { xs: 248, md: 184 },
                    overflowY: 'auto',
                    overflowX: 'hidden',
                    pr: 1,
                    overscrollBehavior: 'contain',
                  }}
                >
                  {rooms.length === 0 ? (
                    <Typography sx={{ fontWeight: 500, fontSize: 16, lineHeight: '20px', color: scene.muted }}>
                      Комнат пока нет — создайте первую.
                    </Typography>
                  ) : (
                    rooms.map((r) => (
                      <RoomCard
                        key={r.id}
                        pal={pal}
                        room={r}
                        mePlayerId={playerId.current}
                        busy={busy || waitingGameId === r.id || (r.players.includes(playerId.current) && r.ownerId !== playerId.current)}
                        minPlayers={MIN_PLAYERS}
                        bg={dark ? pal.surfaceAlt : '#f1e6f2'}
                        onJoin={(id) => void joinRoom(id)}
                        onStart={(room) => void startGame(room)}
                      />
                    ))
                  )}
                </Box>
              </Box>

              {/* Блок «Правила комнаты» (17:34951): вёрстка заголовка из макета,
                  контента у lobby API нет — поэтому явная пометка вместо фальшивых настроек */}

            </Box>
          </Box>

          {/* ── Пригласить и подготовиться (17:35004): реальные данные и действия ── */}
          <Box sx={{ mt: { xs: '24px', md: '16px' }, display: 'flex', alignItems: 'center', gap: 3, flexWrap: 'wrap' }}>
            <Box sx={{ minWidth: 0 }}>
              <Typography sx={{ fontWeight: 800, fontSize: 14, lineHeight: '17.5px', letterSpacing: '0.02em', color: scene.violet }}>
                ПРИГЛАСИТЬ ДРУЗЕЙ
              </Typography>
              <Box sx={{ display: 'flex', alignItems: 'baseline', gap: 2, flexWrap: 'wrap' }}>
                <Typography sx={{ fontWeight: 800, fontSize: 25, lineHeight: '31.25px', color: scene.ink }}>
                  Комната: {myRoom?.name ?? '—'}
                </Typography>
                {shareLink ? (
                  <StoneButton variant="ghost" onClick={() => void navigator.clipboard?.writeText(shareLink)}>
                    Скопировать ссылку ↗
                  </StoneButton>
                ) : (
                  <Typography sx={{ fontWeight: 500, fontSize: 14, color: scene.muted }}>
                    Ссылка появится после старта партии
                  </Typography>
                )}
              </Box>
            </Box>
            <Box sx={{ flex: 1 }} />
            {error ? (
              <Alert severity="error" onClose={() => setError(null)} sx={{ borderRadius: '9px' }}>
                {error}
              </Alert>
            ) : (
              <Typography sx={{ fontWeight: 500, fontSize: 16, lineHeight: '20px', color: scene.muted }}>
                {myRoom
                  ? `В комнате ${myRoom.players.length} из ${myRoom.maxPlayers} · старт по кнопке справа`
                  : 'Войдите в комнату или создайте новую'}
              </Typography>
            )}
            {myRoom && (
              <StoneButton variant="ghost" onClick={() => void leaveRoom()} disabled={busy || myRoom.status !== 'waiting'}>
                Покинуть
              </StoneButton>
            )}
            <StoneButton
              variant="primary"
              onClick={() => myRoom && void startGame(myRoom)}
              disabled={busy || !myRoom || myRoom.ownerId !== playerId.current || !myRoom.players.includes(playerId.current) || myRoom.status !== 'waiting' || myRoom.players.length < MIN_PLAYERS}
              hint={myRoom && myRoom.ownerId !== playerId.current ? 'начать может только хозяин' : myRoom && myRoom.players.length < MIN_PLAYERS ? 'нужно от 2 игроков' : undefined}
            >
              {waitingGameId === myRoom?.id ? 'Запускаем…' : myRoom?.status === 'in_progress' ? 'Игра началась' : 'Начать игру'}
            </StoneButton>
          </Box>

          {/* ── Футер сцены (17:35018): слева девиз, справа измеренный RTT ── */}
          <Box sx={{ mt: { xs: '20px', md: '14px' }, display: 'flex', justifyContent: 'space-between', gap: 2, flexWrap: 'wrap' }}>
            <Typography sx={{ fontWeight: 500, fontSize: 13, lineHeight: '16.25px', color: scene.muted }}>
              Собери семерых. Предай остальных.
            </Typography>
            <Typography data-testid="lobby-footer-status" sx={{ fontWeight: 500, fontSize: 13, lineHeight: '16.25px', color: scene.muted, whiteSpace: 'nowrap' }}>
              {rtt === null ? '● Нет связи' : `● Подключено · ${rtt} мс`}
            </Typography>
          </Box>
        </Box>

        {/* ── Заклёпки по углам борта (17:34904..17:34907) ── */}
        {[
          { key: 'tl', side: 'left' as const, top: false },
          { key: 'tr', side: 'right' as const, top: false },
          { key: 'bl', side: 'left' as const, top: true },
          { key: 'br', side: 'right' as const, top: true },
        ].map((r) => (
          <Box
            key={r.key}
            sx={{
              position: 'absolute',
              [r.side]: 41,
              [r.top ? 'bottom' : 'top']: 28,
              width: { xs: 20, md: 28 },
              height: { xs: 20, md: 28 },
              borderRadius: '50%',
              background: scene.rivetBg,
              border: `2px solid ${scene.rivetBorder}`,
              boxShadow: `0 8px 18px rgba(96, 71, 117, 0.21), inset 0 2px 2px rgba(255, 255, 255, 0.25)`,
              display: { xs: 'none', md: 'block' },
            }}
          />
        ))}
      </Box>
    </Box>
  );
}
