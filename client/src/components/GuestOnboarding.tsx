import React from 'react';
import { Box, Button, TextField, Typography } from '@mui/material';
import { fonts, homeMenu, palette } from '../theme/tokens';
import woodTable from '../assets/home/wood-table.png';

interface GuestOnboardingProps {
  initialName?: string;
  onContinue: (name: string) => void;
}

/** Минимальный экран гостевого входа в палитре и фактуре меню «Радужная». */
export default function GuestOnboarding({ initialName = '', onContinue }: GuestOnboardingProps) {
  const [name, setName] = React.useState(initialName);
  const normalizedName = name.trim();
  const canContinue = normalizedName.length > 0;

  const submit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (canContinue) onContinue(normalizedName);
  };

  return (
    <Box component="main" sx={{
      minHeight: '100vh', width: '100%', display: 'grid', placeItems: 'center', overflow: 'hidden', position: 'relative', p: 3,
      backgroundImage: `linear-gradient(111.44deg, ${homeMenu.rainbow.map((color, index) => `${color} ${index * 20}%`).join(', ')}), url(${woodTable})`,
      backgroundBlendMode: 'soft-light, normal', backgroundSize: 'cover', backgroundPosition: 'center',
      '&::before': { content: '""', position: 'absolute', inset: 0, background: 'rgba(255, 247, 252, 0.36)', pointerEvents: 'none' },
    }}>
      <Box component="form" onSubmit={submit} aria-labelledby="guest-welcome-title" sx={{
        position: 'relative', zIndex: 1, width: 'min(100%, 480px)', p: { xs: 3, sm: 5 }, borderRadius: '26px',
        border: `2px solid ${homeMenu.boardEdge}`, background: 'rgba(255, 254, 249, 0.96)',
        boxShadow: '0 14px 42px rgba(96, 71, 117, 0.28), inset 0 2px 2px rgba(255, 255, 255, 0.7)', textAlign: 'center',
      }}>
        <Typography id="guest-welcome-title" component="h1" sx={{
          fontFamily: fonts.display, fontSize: { xs: 38, sm: 48 }, fontWeight: 700, color: palette.atlasInk, mb: 1,
        }}>
          Добро пожаловать!
        </Typography>
        <Typography sx={{ color: palette.textMuted, mb: 3 }}>
          Как тебя называть за игровым столом?
        </Typography>
        <TextField autoFocus required fullWidth label="Твоё имя" value={name}
          onChange={(event) => setName(event.target.value)} inputProps={{ maxLength: 24, 'aria-label': 'Твоё имя' }}
          sx={{ mb: 2.5, '& .MuiOutlinedInput-root': { borderRadius: '12px', bgcolor: '#fff' } }} />
        <Button type="submit" fullWidth variant="contained" disabled={!canContinue} sx={{
          minHeight: 52, borderRadius: '12px', color: '#fff',
          background: `linear-gradient(135deg, ${homeMenu.faceVioletTop}, ${homeMenu.faceVioletBottom})`,
          boxShadow: '0 5px 12px rgba(96, 71, 117, 0.28)',
          '&:hover': { background: `linear-gradient(135deg, ${homeMenu.faceVioletTop}, ${homeMenu.faceVioletBottom})`, filter: 'brightness(1.06)' },
          '&.Mui-disabled': { color: 'rgba(255,255,255,0.72)', background: '#a79aad' },
        }}>
          Продолжить
        </Button>
      </Box>
    </Box>
  );
}
