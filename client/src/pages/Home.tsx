import React from 'react';
import { Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, Slider, Stack, Switch, TextField, Typography } from '@mui/material';
import { useNavigate } from 'react-router-dom';
import { useThemeMode } from '../hooks/useThemeMode';
import { fonts, palette, homeMenu, homeDark } from '../theme/tokens';
import darkWoodTable from '../assets/home/dark-wood-table.png';
import darkFelt from '../assets/home/dark-felt.png';
import darkCompanion from '../assets/home/dark-card-magical-companion.png';
import darkHero from '../assets/home/dark-card-bold-hero.png';
import backgroundMusic from '../assets/home/bgm-main.mp3';
// Ассеты, выгруженные из Figma (файл UNICORNS, frame 17:34802)
import woodTable from '../assets/home/wood-table.png';
import sealOuter from '../assets/home/seal-outer.png';
import sealRing from '../assets/home/seal-ring.png';
import cardBeastMaster from '../assets/home/card-beast-master.png';
import cardBabyPegas from '../assets/home/card-baby-pegas.png';
// Живые данные сцены: ник — identity/localStorage, RTT и featured-карты — REST API
import { api } from '../api';
import { getNickname, setNickname } from '../utils/identity';
import { resolveServerImagePath } from '../utils/cardImage';

/** Базовый размер сцены макета (frame 17:34802, 1920×1080) */
const SCENE_W = 1920;
const SCENE_H = 1080;

/** Слои стола: фон-дерево выгружен из Figma, радужная лессировка — градиент поверх */
const glaze = `linear-gradient(90deg, ${homeMenu.rainbow.join(', ')})`;

/** Каменная кнопка меню (инстанс 17:34822 и копии): корпус 252×80 r10 + грань 240×68 r6 */
function MenuStone(props: { x: number; y: number; label: string; violet?: boolean; onClick?: () => void }) {
  const face = props.violet
    ? { from: homeMenu.faceVioletTop, to: homeMenu.faceVioletBottom }
    : { from: homeMenu.faceLilacTop, to: homeMenu.faceLilacBottom };
  return (
    <Box
      component="button"
      type="button"
      aria-label={props.label}
      onClick={props.onClick}
      sx={{
        position: 'absolute',
        left: props.x,
        top: props.y,
        width: 252,
        height: 80,
        borderRadius: '10px',
        bgcolor: homeMenu.stoneDark,
        border: `1px solid ${homeMenu.stoneEdge}`,
        boxShadow: '0 6px 12px rgba(0, 0, 0, 0.73)',
        p: '6px',
        cursor: props.onClick ? 'pointer' : 'default',
        textAlign: 'inherit',
        font: 'inherit',
        '&:focus-visible': { outline: `3px solid ${palette.atlasGold}`, outlineOffset: 4 },
        '&:hover': props.onClick ? { filter: 'brightness(1.12)', transform: 'translateY(-2px)' } : undefined,
        transition: 'filter 160ms ease, transform 160ms ease',
      }}
    >
      <Box
        sx={{
          position: 'relative',
          width: '100%',
          height: '100%',
          borderRadius: '6px',
          border: `1px solid ${homeMenu.faceEdge}`,
          background: `linear-gradient(135deg, ${face.from}, ${face.to})`,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        {/* Золотые гравированные студы по бокам (подслои Engraved stud) */}
        <Box
          sx={{
            position: 'absolute',
            left: 11,
            top: '50%',
            transform: 'translateY(-50%)',
            width: 8,
            height: 12,
            borderRadius: 2,
            bgcolor: palette.atlasGold,
          }}
        />
        <Box
          sx={{
            position: 'absolute',
            right: 11,
            top: '50%',
            transform: 'translateY(-50%)',
            width: 8,
            height: 12,
            borderRadius: 2,
            bgcolor: palette.atlasGold,
          }}
        />
        <Typography
          sx={{
            fontFamily: fonts.body,
            fontWeight: 400,
            fontSize: 20,
            lineHeight: '27.3px',
            color: palette.cardWhite,
            userSelect: 'none',
          }}
        >
          {props.label}
        </Typography>
      </Box>
    </Box>
  );
}

/** Карта featured-подборки: контракт GET /api/cards/featured/random (Бэкенд) */
interface FeaturedCard {
  id: string;
  name: string;
  image: string | null;
}

/** Экран «Радужная · Главное меню» — вёрстка 1:1 по Figma frame 17:34802 */
export default function Home() {
  const { mode, setMode } = useThemeMode();
  const navigate = useNavigate();
  const wrapRef = React.useRef<HTMLDivElement>(null);
  /** Масштаб сцены под доступную область shell (дравер 260px + паддинги) */
  const [scale, setScale] = React.useState(1);
  const [activeDialog, setActiveDialog] = React.useState<'rules' | 'settings' | 'profile' | null>(null);
  const [profileName, setProfileName] = React.useState(() => getNickname());
  const [musicEnabled, setMusicEnabled] = React.useState(false);
  const [musicVolume, setMusicVolume] = React.useState(25);
  const audioRef = React.useRef<HTMLAudioElement>(null);

  /* ── Локальный ник игрока: источник — identity/localStorage (аккаунтов нет) ── */
  const [nickname, setNickname] = React.useState(() => getNickname());
  React.useEffect(() => {
    const sync = () => setNickname(getNickname());
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, []);

  /* ── Измеренный RTT: OPTIONS /api/health каждые 10 с, не зашитое значение ── */
  const [rtt, setRtt] = React.useState<number | null>(null);
  React.useEffect(() => {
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

  /* ── Featured-карты: GET /api/cards/featured/random; пусто/ошибка → заглушки ── */
  const [featured, setFeatured] = React.useState<FeaturedCard[]>([]);
  React.useEffect(() => {
    let alive = true;
    api
      .get<FeaturedCard[]>('/cards/featured/random', { timeout: 8000 })
      .then((res) => {
        if (!alive) return;
        setFeatured(Array.isArray(res.data) ? res.data.slice(0, 2) : []);
      })
      .catch(() => {
        if (alive) setFeatured([]);
      });
    return () => {
      alive = false;
    };
  }, []);

  /* ── Токены сцены по режиму темы: светлый макет или приглушённый тёмный вариант ── */
  const dark = mode === 'dark';

  const saveProfile = () => {
    const nextName = profileName.trim().slice(0, 24);
    if (!nextName) return;
    setNickname(nextName);
    setNickname(nextName);
    setProfileName(nextName);
    setActiveDialog(null);
  };

  const toggleMusic = (enabled: boolean) => {
    setMusicEnabled(enabled);
    const audio = audioRef.current;
    if (!audio) return;
    if (enabled) {
      audio.volume = musicVolume / 100;
      void audio.play().catch(() => setMusicEnabled(false));
    } else {
      audio.pause();
    }
  };
  const scene = {
    ink: dark ? homeDark.ink : palette.atlasInk,
    muted: dark ? homeDark.muted : palette.atlasMuted,
    violet: dark ? homeDark.violet : palette.atlasViolet,
    boardBg: dark
      ? homeDark.boardBg
      : `linear-gradient(111.44deg, ${homeMenu.rainbow.map((c, i) => `${c} ${i * 20}%`).join(', ')})`,
    boardBorder: dark ? homeDark.boardBorder : homeMenu.boardEdge,
    boardShadow: dark ? homeDark.boardShadow : homeMenu.boardShadow,
    boardInset: dark ? homeDark.boardInset : homeMenu.boardInset,
    inlayBg: dark ? homeDark.inlayBg : palette.atlasInlay,
    inlayBorder: dark ? homeDark.inlayBorder : palette.atlasLilac,
    feltBg: dark ? homeDark.feltBg : `linear-gradient(115.37deg, ${homeMenu.feltTop}, ${homeMenu.feltBottom})`,
    feltBorder: dark ? homeDark.feltBorder : homeMenu.feltEdge,
    feltShadow: dark ? homeDark.feltShadow : homeMenu.feltInset,
    glazeOpacity: dark ? homeDark.glazeOpacity : 0.9,
    dim: homeDark.dim,
    pillBg: dark ? homeDark.pillBg : homeMenu.pillBg,
    pillInactive: dark ? homeDark.pillInactive : homeMenu.pillBg,
    pillActiveDark: homeDark.pillActiveDark,
    pillShadow: dark ? homeDark.pillShadow : '0 2px 8px rgba(84, 67, 43, 0.18)',
    rivetBg: dark ? homeDark.rivetBg : 'linear-gradient(135deg, #ffffff, #ead6a3)',
    rivetBorder: dark ? homeDark.rivetBorder : homeMenu.rivetEdge,
  };

  React.useLayoutEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const update = () => {
      const r = el.getBoundingClientRect();
      setScale(Math.min(r.width / SCENE_W, r.height / SCENE_H));
    };
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);

  return (
    <Box
      ref={wrapRef}
      sx={{
        position: 'relative',
        width: '100%',
        minWidth: 0,
        height: 'calc(100vh - 112px)',
        minHeight: 560,
        overflow: 'hidden',
      }}
    >
      {/* Сцена центрируется абсолютно, чтобы её min-content не распирал flex-shell */}
      <div
        style={{
          position: 'absolute',
          left: '50%',
          top: '50%',
          width: SCENE_W * scale,
          height: SCENE_H * scale,
          transform: 'translate(-50%, -50%)',
        }}
      >
        <div
          style={{
            width: SCENE_W,
            height: SCENE_H,
            position: 'absolute',
            top: 0,
            left: 0,
            transform: `scale(${scale})`,
            transformOrigin: 'top left',
            overflow: 'hidden',
            fontFamily: fonts.body,
            color: scene.ink,
          }}
        >
          {/* ── Фон: деревянный стол (17:34901) + радужная лессировка 90% (17:34900) ── */}
          <img
            src={dark ? darkWoodTable : woodTable}
            alt=""
            style={{ position: 'absolute', inset: 0, width: SCENE_W, height: SCENE_H, objectFit: 'cover' }}
          />
          {!dark && <div style={{ position: 'absolute', inset: 0, background: glaze, opacity: scene.glazeOpacity }} />}

          {/* ── Слои стола по Figma: борт (17:34899) → кромка (17:34898) → сукно (17:34897) ── */}
          <div
            style={{
              position: 'absolute',
              left: 24,
              top: 114,
              width: 1872,
              height: 918,
              borderRadius: homeMenu.boardRadius,
              /* Радужный градиент борта: 6 стопов; CSS-угол 111.44° = atan2(1872, −0.8·918) из handles (0,0)→(1,0.8) при bbox 1872×918 */
              background: scene.boardBg,
              border: `3px solid ${scene.boardBorder}`,
              boxSizing: 'border-box',
              boxShadow: `${scene.boardShadow}, ${scene.boardInset}`,
            }}
          />
          <div
            style={{
              position: 'absolute',
              left: 39,
              top: 129,
              width: 1842,
              height: 888,
              borderRadius: homeMenu.inlayRadius,
              background: scene.inlayBg,
              border: `2px solid ${scene.inlayBorder}`,
              boxSizing: 'border-box',
            }}
          />
          <div
            style={{
              position: 'absolute',
              left: 53,
              top: 143,
              width: 1814,
              height: 860,
              borderRadius: homeMenu.feltRadius,
              /* Градиент сукна: CSS-угол 115.37° = atan2(1814, −860) из handles (0,0)→(1,1) при bbox 1814×860 */
              background: dark ? `url(${darkFelt}) center / cover no-repeat` : scene.feltBg,
              border: `3px solid ${scene.feltBorder}`,
              boxSizing: 'border-box',
              boxShadow: scene.feltShadow,
            }}
          />

          {/* ── Печать-кольцо за картами героя (17:34895 внешнее, 17:34896 внутреннее) ── */}
          <img src={sealOuter} alt="" style={{ position: 'absolute', left: 659, top: 252, width: 602, height: 602 }} />
          <img src={sealRing} alt="" style={{ position: 'absolute', left: 679, top: 272, width: 562, height: 562 }} />

          {/* ── Карты героя (17:34854): featured-карты из GET /api/cards/featured/random; при пустой подборке или ошибке — заглушки из Figma ── */}
          {dark ? (
            <>
              <img src={darkCompanion} alt="Магический единорог и Повелитель зверей" data-testid="home-featured-card-dark" style={{ position: 'absolute', left: 1020, top: 313, width: 352, height: 429, objectFit: 'cover', borderRadius: 12 }} />
              <img src={darkHero} alt="Малыш единорога и Малыш Пегасорог" data-testid="home-featured-card-dark" style={{ position: 'absolute', left: 1168, top: 275, width: 399, height: 527, objectFit: 'cover', borderRadius: 12 }} />
            </>
          ) : featured.length === 2
            ? featured.map((card, i) => {
                const src =
                  resolveServerImagePath(card.image ?? undefined) ?? (i === 0 ? cardBabyPegas : cardBeastMaster);
                return (
                  <img
                    key={card.id}
                    src={src}
                    alt={card.name}
                    data-testid="home-featured-card"
                    style={{
                      position: 'absolute',
                      left: i === 0 ? 1020 : 1168,
                      top: i === 0 ? 313 : 275,
                      width: i === 0 ? 352 : 399,
                      height: i === 0 ? 429 : 527,
                      objectFit: 'cover',
                      borderRadius: 12,
                    }}
                  />
                );
              })
            : (
              <>
                <img src={cardBabyPegas} alt="" data-testid="home-featured-fallback" style={{ position: 'absolute', left: 1020, top: 313, width: 352, height: 429 }} />
                <img src={cardBeastMaster} alt="" data-testid="home-featured-fallback" style={{ position: 'absolute', left: 1168, top: 275, width: 399, height: 527 }} />
              </>
            )}

          {/* ── Магический круг и ореол поверх карт (17:34853, 17:34852) ── */}
          <div
            style={{
              position: 'absolute',
              left: 1060,
              top: 292,
              width: 520,
              height: 520,
              borderRadius: '50%',
              border: `1px solid ${scene.violet}`,
              pointerEvents: 'none',
            }}
          />
          <div
            style={{
              position: 'absolute',
              left: 1020,
              top: 252,
              width: 600,
              height: 600,
              borderRadius: '50%',
              border: `2px solid ${scene.violet}`,
              opacity: 0.3,
              pointerEvents: 'none',
            }}
          />

          {/* ── Искры (17:34890 fs44 и 17:34891 fs38) ── */}
          <Typography
            sx={{
              position: 'absolute',
              left: 989,
              top: 257,
              fontWeight: 500,
              fontSize: 44,
              lineHeight: '55px',
              color: scene.violet,
            }}
          >
            ✦
          </Typography>
          <Typography
            sx={{
              position: 'absolute',
              left: 1680,
              top: 752,
              fontWeight: 500,
              fontSize: 38,
              lineHeight: '47.5px',
              color: scene.violet,
            }}
          >
            ✦
          </Typography>

          {/* ── Подписи героя (17:34888, 17:34889) ── */}
          <Typography
            sx={{
              position: 'absolute',
              left: 1084,
              top: 867,
              width: 533,
              fontFamily: fonts.display,
              fontWeight: 700,
              fontSize: 34,
              lineHeight: '42.5px',
              color: scene.ink,
              whiteSpace: 'nowrap',
            }}
          >
            Маленький. Крылатый. Уже осуждает.
          </Typography>
          <Typography
            sx={{
              position: 'absolute',
              left: 1227,
              top: 919,
              fontFamily: fonts.body,
              fontWeight: 500,
              fontSize: 17,
              lineHeight: '21.3px',
              color: scene.muted,
              whiteSpace: 'nowrap',
            }}
          >
            Дружба в комплект не входит.
          </Typography>

          {/* ── Шапка: бренд слева (17:34809, 17:34810) ── */}
          <Typography
            sx={{
              position: 'absolute',
              left: 44,
              top: 27,
              fontFamily: fonts.display,
              fontWeight: 700,
              fontSize: 34,
              lineHeight: '42.5px',
              color: scene.ink,
            }}
          >
            Неудержимые единорожки
          </Typography>
          <Typography
            sx={{
              position: 'absolute',
              left: 44,
              top: 74,
              fontWeight: 500,
              fontSize: 12,
              lineHeight: '15px',
              letterSpacing: '1.4px',
              color: scene.violet,
            }}
          >
            МИЛОТА С ПОДВОХОМ
          </Typography>

          {/* ── Шапка: профиль (17:34811) ── */}
          <Typography
            sx={{
              position: 'absolute',
              left: 924,
              top: 47,
              fontWeight: 800,
              fontSize: 18,
              lineHeight: '22.5px',
              color: scene.ink,
              whiteSpace: 'nowrap',
            }}
          >
            {nickname} · в сети
          </Typography>

          {/* ── Плашка темы (17:34812): чипы 138×36 r20, активный чип следует режиму ── */}
          <Box
            sx={{
              position: 'absolute',
              left: 1586,
              top: 35,
              width: 290,
              height: 46,
              borderRadius: '24px',
              bgcolor: scene.pillBg,
              boxShadow: scene.pillShadow,
              display: 'flex',
              alignItems: 'center',
              p: '5px',
              gap: '4px',
            }}
          >
            <Box
              onClick={() => setMode('dark')}
              data-testid="home-theme-dark"
              sx={{
                width: 138,
                height: 36,
                borderRadius: `${homeMenu.themeOptionRadius}px`,
                bgcolor: dark ? scene.pillActiveDark : scene.pillInactive,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                cursor: 'pointer',
              }}
            >
              <Typography sx={{ fontWeight: 800, fontSize: 15, lineHeight: '19px', color: dark ? palette.atlasCream : scene.muted }}>
                ☾ Мрачная
              </Typography>
            </Box>
            <Box
              onClick={() => setMode('rainbow')}
              data-testid="home-theme-rainbow"
              sx={{
                width: 138,
                height: 36,
                borderRadius: `${homeMenu.themeOptionRadius}px`,
                background: dark ? scene.pillInactive : `linear-gradient(90deg, ${homeMenu.rainbow.join(', ')})`,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                cursor: 'pointer',
              }}
            >
              <Typography sx={{ fontWeight: 800, fontSize: 15, lineHeight: '19px', color: dark ? scene.ink : palette.atlasInk }}>
                ✦ Радужная
              </Typography>
            </Box>
          </Box>

          {/* ── Левая колонка меню (17:34817) ── */}
          <Typography
            sx={{
              position: 'absolute',
              left: 160,
              top: 216,
              fontWeight: 800,
              fontSize: 16,
              lineHeight: '20px',
              letterSpacing: '3px',
              color: scene.violet,
            }}
          >
            КАРТОЧНАЯ ИГРА О ДРУЖБЕ. ПОЧТИ.
          </Typography>
          <Typography
            sx={{
              position: 'absolute',
              left: 160,
              top: 258,
              width: 720,
              fontFamily: fonts.display,
              fontWeight: 700,
              fontSize: 86,
              lineHeight: '81.7px',
              color: scene.ink,
              whiteSpace: 'pre-line',
            }}
          >
            {'Неудержимые\nединорожки'}
          </Typography>
          <Typography
            sx={{
              position: 'absolute',
              left: 160,
              top: 444,
              width: 610,
              fontWeight: 500,
              fontSize: 23,
              lineHeight: '28.8px',
              color: scene.muted,
            }}
          >
            Соберите свою армию единорогов. Разрушьте чужие планы. Не доверяйте милым лицам.
          </Typography>

          {/* Кнопки: 2 ряда по 2 (ряды 17:34821 и 17:34836) */}
          <MenuStone x={160} y={524} label="Играть" violet onClick={() => navigate('/lobby')} />
          <MenuStone x={432} y={524} label="Правила" onClick={() => setActiveDialog('rules')} />
          <MenuStone x={160} y={626} label="Настройки" onClick={() => setActiveDialog('settings')} />
          <MenuStone x={432} y={626} label="Профиль" onClick={() => setActiveDialog('profile')} />
          <Typography
            sx={{
              position: 'absolute',
              left: 160,
              top: 728,
              fontWeight: 500,
              fontSize: 15,
              lineHeight: '18.8px',
              color: scene.violet,
              whiteSpace: 'nowrap',
            }}
          >
            {'2–8 игроков  ·  7 единорогов до победы  ·  бесконечный хаос'}
          </Typography>

          {/* ── Футер (17:34893, 17:34894) ── */}
          <Typography
            sx={{
              position: 'absolute',
              left: 58,
              top: 1042,
              fontWeight: 500,
              fontSize: 13,
              lineHeight: '16.3px',
              color: scene.muted,
            }}
          >
            Собери семерых. Предай остальных.
          </Typography>
          <Typography
            data-testid="home-footer-status"
            sx={{
              position: 'absolute',
              left: 1724,
              top: 1042,
              fontWeight: 500,
              fontSize: 13,
              lineHeight: '16.3px',
              color: scene.muted,
              whiteSpace: 'nowrap',
            }}
          >
            {rtt === null ? '● Нет связи' : `● Подключено · ${rtt} мс`}
          </Typography>

          {/* ── Заклёпки по углам стола (17:34803..17:34806): градиент + тени ── */}
          {[
            [41, 132],
            [1851, 132],
            [41, 988],
            [1851, 988],
          ].map(([x, y]) => (
            <Box
              key={`${x}-${y}`}
              sx={{
                position: 'absolute',
                left: x,
                top: y,
                width: 28,
                height: 28,
                borderRadius: '50%',
                background: scene.rivetBg,
                border: `2px solid ${scene.rivetBorder}`,
                boxShadow: `0 8px 18px rgba(96, 71, 117, 0.21), inset 0 2px 2px rgba(255, 255, 255, 0.25)`,
              }}
            />
          ))}
        </div>
      </div>

      <Dialog open={activeDialog === 'rules'} onClose={() => setActiveDialog(null)} fullWidth maxWidth="sm" aria-labelledby="home-rules-title">
        <DialogTitle id="home-rules-title" sx={{ fontFamily: fonts.display, fontSize: 30 }}>Как играть</DialogTitle>
        <DialogContent dividers><Stack spacing={1.5}><Typography>Соберите семь единорогов в своей конюшне, пока соперники меняют правила и мешают друг другу.</Typography><Typography>В свой ход возьмите карту, затем разыграйте карту или используйте действие. Следите за эффектами на картах.</Typography><Typography>Мгновенные карты «Не ржи!» отменяют розыгрыш — если успеете ответить.</Typography><Typography variant="body2" color="text.secondary">Подробные эффекты и исключения указаны на каждой карте.</Typography></Stack></DialogContent>
        <DialogActions><Button onClick={() => setActiveDialog(null)}>Понятно</Button><Button variant="contained" onClick={() => { setActiveDialog(null); navigate('/lobby'); }}>К столу</Button></DialogActions>
      </Dialog>
      <Dialog open={activeDialog === 'settings'} onClose={() => setActiveDialog(null)} fullWidth maxWidth="xs" aria-labelledby="home-settings-title">
        <DialogTitle id="home-settings-title" sx={{ fontFamily: fonts.display, fontSize: 30 }}>Настройки</DialogTitle>
        <DialogContent dividers><Stack spacing={2}><Stack direction="row" alignItems="center" justifyContent="space-between"><Typography>Фоновая музыка</Typography><Switch checked={musicEnabled} onChange={(_, checked) => toggleMusic(checked)} inputProps={{ 'aria-label': 'Фоновая музыка' }} /></Stack>
        <Box sx={{ px: 1 }}><Typography variant="body2" gutterBottom>Громкость</Typography><Slider aria-label="Громкость музыки" min={0} max={100} value={musicVolume} disabled={!musicEnabled} valueLabelDisplay="auto" onChange={(_, value) => { const next = Array.isArray(value) ? value[0] : value; setMusicVolume(next); if (audioRef.current) audioRef.current.volume = next / 100; }} /></Box><Typography variant="body2" color="text.secondary">Оформление можно переключить кнопкой в верхней части стола.</Typography></Stack></DialogContent>
        <DialogActions><Button onClick={() => setActiveDialog(null)}>Готово</Button></DialogActions>
      </Dialog>
      <Dialog open={activeDialog === 'profile'} onClose={() => setActiveDialog(null)} fullWidth maxWidth="xs" aria-labelledby="home-profile-title">
        <DialogTitle id="home-profile-title" sx={{ fontFamily: fonts.display, fontSize: 30 }}>Профиль игрока</DialogTitle>
        <DialogContent dividers><Stack spacing={2}><TextField autoFocus fullWidth label="Ваш ник" value={profileName} inputProps={{ maxLength: 24 }} onChange={(event) => setProfileName(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter') saveProfile(); }} /><Typography variant="body2" color="text.secondary">Вы играете как гость. Статистика партий пока не сохраняется.</Typography></Stack></DialogContent>
        <DialogActions><Button onClick={() => setActiveDialog(null)}>Отмена</Button><Button variant="contained" disabled={!profileName.trim()} onClick={saveProfile}>Сохранить ник</Button></DialogActions>
      </Dialog>
      <audio ref={audioRef} src={backgroundMusic} loop preload="none" />
    </Box>
  );
}
