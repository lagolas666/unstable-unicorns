/**
 * Дизайн-токены «Неудержимых единорогов».
 * Источник — макет Figma uFi17rJNF6C0SHfUXv4V6o, страница UNICORNS (119:43606).
 * Таблица соответствия: docs/figma-mapping.md
 *
 * Правило проекта: цвета, тени, радиусы и шрифты берём ТОЛЬКО отсюда.
 * Хардкод hex в компонентах запрещён — иначе тема снова расходится с макетом.
 *
 * Два набора цветов в palette:
 * - базовые ключи (pinkWood, tableDark, gold, …) — текущие потребители:
 *   theme/index.ts и 5 компонентов ui/, их переименование сломает сборку;
 * - atlas* — палитра атласа 01.11.2026, канон для новых экранов.
 * Базовые ключи удаляем, когда последний потребитель переедет на atlas*.
 */

// ─── Палитра (частоты вхождений в макете) ────────────────────────────────────
export const palette = {
  // Нейтрали и поверхности
  pinkWood: '#f6dfe5', // фон «Радужного стола» 123:3128
  softLight: '#fff2f6', // «Мягкий свет» 123:3370
  cardWhite: '#ffffff', // поверхность карт (33)
  libraryPaper: '#faf4f8', // фон UI-библиотеки 121:7918
  tableDark: '#2c1a0e', // фон «Стола» 121:7560
  tableInk: '#18100a', // верхняя панель тёмного стола
  deepInk: '#2a1a0e', // глубокий тёмный (18)

  // Текст
  textMuted: '#967586', // основной текст на светлом (51)
  textStrong: '#584052', // заголовки (31)
  textOnDark: '#e8d5a3', // светлое золото на тёмном (11)

  // Акценты
  pink: '#d65b97', // магия, выбранное (25)
  purple: '#a184c4', // волшебные единороги (15)
  blue: '#61b4d0', // голубой (14)
  green: '#65b69e', // зелёный (11)
  lime: '#7ed87e', // салатовый (10)

  // Камень и золото
  stone: '#9b8a6a', // камень кнопок (20)
  stoneDeep: '#6b5d44', // тень камня (производное)
  gold: '#b99c62', // золото: рамки и заголовки (16)
  goldLight: '#e8d5a3', // светлое золото (11)

  // Ошибки и предупреждения (вне макета, подобраны под палитру)
  errorOnLight: '#c2414f',
  errorOnDark: '#e06a6a',

  // Палитра нового атласа UNICORNS (01.11.2026, частоты по 6091 узлу)
  atlasCream: '#f5e5c4', // текст на тёмном (423)
  atlasGoldText: '#d0ab69', // золотой текст (298)
  atlasInk: '#352745', // текст на светлом (297)
  atlasMuted: '#75647e', // вторичный текст (293)
  atlasViolet: '#9851ce', // акцент, фаза «Сейчас» (268)
  atlasMutedDark: '#beb49c', // приглушённый на тёмном (254)
  atlasSurfaceDark: '#302337', // поверхность тёмная (139)
  atlasBronze: '#8e774c', // границы конюшни (121)
  atlasGold: '#b99c62', // золото (116)
  atlasLilac: '#c2a1ce', // сирень (103)
  atlasFelt: '#17251f', // сукно (35)
  atlasPinkWood: '#f6e3e6', // фон радужного стола
  atlasInlay: '#e8d5e9', // инкрустация

  // Радужная разделительная линия (123:3403)
  rainbow: ['#f4acca', '#f5ce8d', '#b7d9be', '#a2d9ed', '#c9b1e7', '#eeacce'],
} as const;

// ─── Экран «Радужная · Главное меню» ─────────────────────────────────────────
// Источник — файл Figma UNICORNS (4BCjokaKin9wiZYFIBhlUo), frame 17:34802.
// Значения сняты REST-экспортом 16.11.2026; переиспользуют atlas* из palette.
export const homeMenu = {
  /** Радужная лессировка дерева: 6 стопов горизонтального градиента (слои 17:34900 и 17:34899) */
  rainbow: ['#ffb8d1', '#ffe7a4', '#b8ead3', '#ade0f4', '#c6a5ec', '#f9b6db'],
  /** Игровое сукно: градиент и золотая кромка (17:34897) */
  feltTop: '#e8dbf2',
  feltBottom: '#d5eae9',
  feltEdge: '#fff6e7',
  /** Резной борт: светлая окантовка и тени (17:34899: drop 0 8px 18px #604775 21% + inner блик белый 25%) */
  boardEdge: '#fff6da',
  boardShadow: '0 8px 18px rgba(96, 71, 117, 0.21)',
  boardInset: 'inset 0 2px 2px rgba(255, 255, 255, 0.25)',
  /** Игровое сукно: внутренняя тень (17:34897: 0 6px 20px #7a5b8a 21%) */
  feltInset: 'inset 0 6px 20px rgba(122, 91, 138, 0.21)',
  /** Камень кнопок: оправа, золото и контур (17:34822) */
  stoneDark: '#34372f',
  stoneGold: '#b9a77a',
  stoneEdge: '#54432b',
  /** Грани кнопок: фиолетовая «Играть» и сиреневые «Правила/Настройки/Профиль» */
  faceVioletTop: '#c28ae9',
  faceVioletBottom: '#7b36ae',
  faceLilacTop: '#b098cb',
  faceLilacBottom: '#75598f',
  faceEdge: '#f3d2ff',
  /** Плашка переключателя темы (17:34812) */
  pillBg: '#fffef9',
  /** Кольцо печати за меню (17:34896) */
  sealRing: '#b8a2c3',
  /** Заклёпки по углам стола (17:34803..17:34806) */
  rivetLight: '#ead6a3',
  rivetEdge: '#bba278',
  /** Радиусы слоёв стола (px, из макета) */
  boardRadius: 72,
  inlayRadius: 60,
  feltRadius: 48,
  themeOptionRadius: 20,
} as const;

// ─── Экран «Мрачная · Главное меню» ──────────────────────────────────────────
// Тёмный вариант сцены Home по мотивам тёмного стола макета (121:7560):
// приглушённый фиолетовый борт вместо радуги, сукно atlasFelt с золотой кромкой.
// Светлая пара значений остаётся в homeMenu; сцена выбирает набор по режиму темы.
export const homeDark = {
  /** Борт: приглушённый фиолетовый градиент вместо радужного */
  boardBg: 'linear-gradient(111.44deg, #4a3a5c 0%, #2e2440 45%, #1d3a3a 100%)',
  boardBorder: '#4a3a5c',
  boardShadow: '0 8px 18px rgba(0, 0, 0, 0.45)',
  boardInset: 'inset 0 2px 2px rgba(255, 255, 255, 0.08)',
  /** Инкрустация и сукно: тёмный фиолет + atlasFelt с золотой кромкой */
  inlayBg: '#241d2e',
  inlayBorder: '#4a3a5c',
  feltBg: 'linear-gradient(115.37deg, #17251f 0%, #101c17 100%)',
  feltBorder: '#b99c62',
  feltShadow: 'inset 0 6px 20px rgba(0, 0, 0, 0.45)',
  /** Текст сцены: cream/muted-dark из атласа + светящаяся сирень для акцентов */
  ink: '#f5e5c4',
  muted: '#beb49c',
  violet: '#c28ae9',
  /** Затемнение деревянного фона по краям сцены */
  dim: 'rgba(14, 10, 20, 0.55)',
  glazeOpacity: 0.3,
  /** Плашка темы: тёмная основа, неактивный и активный чипы */
  pillBg: '#241d2e',
  pillInactive: '#322a3d',
  pillActiveDark: '#17110f',
  pillShadow: '0 2px 8px rgba(0, 0, 0, 0.4)',
  /** Заклёпки: тёмная бронза вместо светлого золота */
  rivetBg: 'linear-gradient(135deg, #3a2f1f, #241d13)',
  rivetBorder: '#6b5d44',
} as const;

// ─── Тени ────────────────────────────────────────────────────────────────────
export const shadows = {
  /** Главная тень макета: x2 y7 blur12 #81576b 19% (27 вхождений) */
  card: '2px 7px 12px rgba(129, 87, 107, 0.19)',
  /** Тёмная накладка: x0 y4 blur10 чёрный 73% (7 вхождений) */
  dark: '0 4px 10px rgba(0, 0, 0, 0.73)',
  /** Лёгкий подъём элементов управления */
  raised: '0 2px 6px rgba(88, 64, 82, 0.18)',
  /** Внутренняя подсветка камня */
  inset: 'inset 0 1px 0 rgba(255, 255, 255, 0.35)',
  none: 'none',
} as const;

// ─── Скругления (по частоте в макете) ────────────────────────────────────────
export const radii = {
  xs: 6, // 19 использований
  sm: 10, // 19
  md: 12, // 43 — самое частое
  lg: 16,
  xl: 24, // 17
  pill: 999,
} as const;

// ─── Шрифты ──────────────────────────────────────────────────────────────────
export const fonts = {
  /** Основной текст: Nunito 400/600/700/800/900 */
  body: '"Nunito", "Segoe UI", Roboto, Arial, sans-serif',
  /** Заголовки зон и логотип: Cormorant Garamond 700 (атлас 01.11.2026) */
  display: '"Cormorant Garamond", "Nunito", Georgia, serif',
  /** Служебные подписи 7–11px: Inter 400/600/700 */
  mono: '"Inter", "Segoe UI", Roboto, sans-serif',
  /** Правила карт: Crimson Text 400 */
  serif: '"Crimson Text", Georgia, serif',
} as const;

/** Трекинг дисплейных заголовков из макета (1–2px на 8–23px кегле) */
export const letterSpacing = { display: '0.08em' } as const;

// ─── Типографическая шкала (29 стилей стола, округлённые) ────────────────────
export const typeScale = {
  micro: 7, // подписи 7/8
  tiny: 8,
  caption: 9, // самый частый кегль подписей
  small: 10,
  label: 11, // подписи кнопок и счётчиков
  body: 12,
  bodyLg: 13,
  subtitle: 14,
  title: 18,
  titleLg: 21,
  cardName: 23,
  hero: 48, // «НЕУДЕРЖИМЫЕ»
} as const;

// ─── Размеры карт (эталон из UI-библиотеки) ──────────────────────────────────
export const cardSizes = {
  /** Эталон библиотеки 123:3793 — 200×305 */
  base: { width: 200, height: 305 },
  /** Выбранная карта 123:3794 — 220×330 */
  selected: { width: 220, height: 330 },
  /** Карта в руке — 182×278 (пропорция 0.656) */
  hand: { width: 182, height: 278 },
  /** Недоступная в руке — 236×327 */
  handLocked: { width: 236, height: 327 },
  /** Своя конюшня — 130×198 (пропорция 0.656) */
  ownStable: { width: 130, height: 198 },
  /** Конюшня оппонента — 80×122 (пропорция 0.656) */
  foeStable: { width: 80, height: 122 },
  /** Сброс — 90×137 (пропорция 0.656) */
  discard: { width: 90, height: 137 },
  /** Рубашка в руке оппонента — 90×137 (пропорция 0.656) */
  foeHand: { width: 90, height: 137 },
  /** Общая колода — 90×137 (пропорция 0.656) */
  deck: { width: 90, height: 137 },
  /** Пропорция эталона: 200:305 */
  ratio: 200 / 305,
} as const;

// ─── Сетка стола 1920×1080 ───────────────────────────────────────────────────
export const tableLayout = {
  width: 1920,
  height: 1080,
  header: 94, // Панель партии 123:3129
  foeZone: 175, // Зона Варека 123:3182
  commonZone: 347, // Общий стол 123:3229
  ownZone: 482, // Зона Серафины 123:3265
  eventLog: { width: 240, height: 146 }, // Журнал событий 123:3230
} as const;

// ─── Эффекты (6 чипов из легенды 123:3162) ───────────────────────────────────
export const effectColors = {
  steal: palette.pink, // КРАЖА
  discard: palette.purple, // СБРОСИТЬ
  draw: palette.blue, // ВЗЯТЬ
  search: palette.green, // НАЙТИ
  destroy: palette.stone, // УНИЧТОЖИТЬ
  cancel: palette.textStrong, // ОТМЕНИТЬ
} as const;

export type EffectKind = keyof typeof effectColors;
