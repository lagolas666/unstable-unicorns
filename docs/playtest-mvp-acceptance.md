# Критерии MVP для плейтеста

**Статус:** зафиксированная граница плейтестового MVP; это целевой критерий, а не заявление, что реализация уже принята.
**Контекст:** «Плейтест сейчас, релиз после прав». Определение составлено по `docs/GAME_RULES.md`, `docs/effect-coverage.md`, `docs/rule-readiness-audit.md`, `docs/qa-e2e-6players-report.md`, `docs/PROJECT_MAP.md`, `docs/MEMORY.md` и текущему срезу `server/data/catalog.v2.json`.
**Снимок каталога для сверки:** 329 записей, SHA-256 `9343c15196ac8c4f559d29aa19b1262e02f14364613bbd855508aedfaa32724e`. Каталог в процессе изменения; перед настройкой активного набора повторно сверить hash и состав.

## 1. Назначение и граница

MVP предназначен для ограниченного тестового плейтеста базового цикла партии, не для релиза полного каталога и всех правил. Временно разрешается узкий ванильный набор, но любое игровое действие должно иметь серверное корректное значение, а состояние всех клиентов — оставаться согласованным. Не реализованные карты/эффекты нельзя оставлять в активной колоде с молчаливым no-op или частичным применением.

## 2. Минимальный сквозной сценарий

1. Создать комнату с названием и видимой вместимостью.
2. Независимым тестовым клиентам присоединиться к комнате до лимита; повторный join идемпотентен; полный стол, несуществующая/уже начатая комната и превышение лимита дают понятный отказ без изменения состава.
3. При допустимом составе запустить партию ровно один раз; всем участникам сопоставляется одна gameId, комната перестаёт принимать игроков, и каждый видит один и тот же начальный state.
4. Начальная раздача: отдельная Nursery; каждому игроку по одному уникальному Baby в Stable и 5 карт в Hand; Baby не берётся в основную колоду и не появляется одновременно в нескольких зонах.
5. Обычный игровой цикл на текущем игроке: обязательный официальный добор (максимум один за ход), одно действие из руки; в MVP действие ограничено картой без эффекта, помещаемой в свою Stable (базовый единорог), затем завершение хода и передача хода следующему игроку.
6. Повторить ходы до достижения победного порога; при 2–5 игроках это 7 единорогов, при 6–8 — 6. Победитель и gameOver показываются одинаково всем участникам; дальнейшие действия отвергаются без мутации.
7. Корректное отображение: состав и места, чья очередь/фаза, рука (только владельцу), Stable каждого игрока, колода/сброс/Nursery и их размеры, выбранные карты и ошибки, ожидание/подключение, заполненная комната, победа/поражение. После каждого успешного действия локальное и серверное состояние совпадают; при сетевой ошибке нет «успешного» ложного UI-состояния.

**Оговорка по зоне Nursery:** стартовая раздача в Nursery подтверждена тестами; активируемое действие «взять Baby из Nursery в Stable» в текущем UI и описанных зрелых REST/socket writers в аудите явно не подтверждено. Оно входит в MVP только после отдельного сквозного подтверждения. До этого Nursery видна как зона/счётчик, но не показывается доступное действие, которое клиент не может выполнить.

## 3. Игроки, вместимость и ротация

- Нормативный диапазон правил/движка: **2–8 игроков включительно**; для победы порог меняется на 6 при 6+.
- Тестовая настройка MVP: **максимум 8**, минимум 2. Уменьшать лимит до 6 из-за того, что макет лобби рисует не более 6 пустых мест, нельзя: макет — ограничение отображения, не правила партии.
- У текущего Lobby API default `maxPlayers=8`, но поле принимается без валидации; серверное создание игры проверяет минимум 2, но не максимум 8. Клиент рисует не более 6 мест (`Lobby.tsx`). Поэтому прежде чем приглашать коллег, сервер обязан валидировать целый `maxPlayers` в диапазоне 2–8 и число участников при старте в том же диапазоне; UI должен показывать все места вплоть до 8.
- **Семь коллег помещаются в одну партию** (7 ≤ 8); ротация для семи не нужна. Если фактическое число участников больше 8, провести ротацию: последовательные партии по 8 или меньше; при 9–16 участниках — две партии, остаток/повторная очередь распределяется до того, как все коллеги сыграют. Не пытаться создать партию вне 2–8.
- Исполняемая конфигурация лобби и POST `/api/game` теперь ограничивают размер партии диапазоном 2–8; Lobby создаёт комнату на 8 мест и показывает восемь мест. Это технически закреплённая граница вместимости, не доказательство готовности всего MVP.

## 4. Реализуемый набор MVP-карт и семантик

Для текущего ограниченного плейтеста включать в колоду только записи, проходящие все проверки: `active !== false`, `deck_count > 0`, тип `basic_unicorn` без `effects`, либо Baby типа `baby_unicorn` с `source_zone === 'nursery_only'` без `effects`. В снимке каталога это **73 Basic Unicorn + 53 Baby Unicorn**; число записей, не количество физических копий.

### Карты

- Реализуемый тип `basic_unicorn`: все 73 соответствующие записи по приведённому фильтру. Полный id-набор зафиксирован ниже.
- Реализуемый тип Baby для начальной раздачи Nursery: все 53 записи с `source_zone: nursery_only` и без эффектов. Только стартовая раздача/возврат в Nursery, если соответствующий writer уже тестом доказан; не выдавать незавершённое «взять Baby из Nursery» как поддерживаемую кнопку.
- Для MVP **не включать** неэффектные карты других типов (например, пустой эффект не доказывает отсутствие требуемой семантики) и любые карты с эффектами/реакциями. Предложение сохранить активный широкий каталог с отключёнными кнопками не подходит: backend может всё равно раздать такие карты; ограничение должно действовать на серверном построении колоды, а не только прятать UI.

### Реализуемые действия/эффекты

- Раздать 5 карт из основной колоды, взять верхнюю карту, потратить/переместить карту из руки и положить Basic Unicorn в свою Stable, сменить активного игрока, проверить победный порог и закончить игру.
- Перемещения между deck/hand/stable/discard/Nursery, отражённые в state, должны быть атомарными, с проверкой зоны/владельца, без дублирования и без тихого успеха при неизвестной карте.
- В MVP не включать эффекты в стойле и мгновенные реакции. Это не «поддержка всех обычных ходов настольных правил», а заранее оговорённый vanilla test mode.

**Полный список id разрешённого набора из текущего каталога** (сверять по фильтру/hash выше; при изменении каталога перечень пересоздать):

```text
angelic_baby_unicorn, apprentice_unicorn, baby_archangel_unicorn, baby_bearicorn, baby_belugacorn,
baby_dragoncorn_black, baby_dragoncorn_blue, baby_dragoncorn_green, baby_dragoncorn_orange, baby_dragoncorn_pink, baby_dragoncorn_red,
baby_dwarficorn, baby_elficorn, baby_gnomicorn, baby_narwhal, baby_nightmare_unicorn, baby_orcicorn, baby_pegasuscorn, baby_penguincorn, baby_slothicorn,
baby_unicorn_black, baby_unicorn_blue, baby_unicorn_brown, baby_unicorn_death, baby_unicorn_elf, baby_unicorn_fisherman, baby_unicorn_flowers, baby_unicorn_forest, baby_unicorn_ghost, baby_unicorn_gingerbread, baby_unicorn_green, baby_unicorn_horror, baby_unicorn_look_back, baby_unicorn_orange, baby_unicorn_pink, baby_unicorn_pirate, baby_unicorn_present, baby_unicorn_purple, baby_unicorn_rainbow, baby_unicorn_red, baby_unicorn_safari, baby_unicorn_sparkles, baby_unicorn_white, baby_unicorn_yellow, baby_unicorn_of_incest,
basic_unicorn_blue, basic_unicorn_green, basic_unicorn_indigo, basic_unicorn_orange, basic_unicorn_purple, basic_unicorn_raincoat, basic_unicorn_red, basic_unicorn_scared, basic_unicorn_school_girl, basic_unicorn_security_guard, basic_unicorn_yellow, basic_unicorn_card, black_hole, blacksmith_unicorn, chainsaw_massicorn, conjoined_baby_unicorn, corn_on_the_cob, cursed_ritual_unicorn, demonic_baby_unicorn, dingocorn, double_agent_unicorn, draconic_unicorn, dragon_cosplay_unicorn, eager_adventurer_unicorn, extra_tail, extreme_adventurer_unicorn, fa_la_llamacorn, faceless_baby_unicorn, first_mer_mate_unicorn, fuckboi_unicorn, fucking_cute_baby_unicorn, fucking_ugly_baby_unicorn, glamping_unicorn, guardsman_unicorn, high_roller_unicorn, horse_with_a_dildo, horse_with_an_ice_cream_cone, imitation, indoor_rockclimber_unicorn, innkeeper_unicorn, innocent_bunnicorn, land_lubber_unicorn, mariah_karaokecorn, medieval_sanitation, mid_sex_charlie_horse, million_dollar_baby_unicorn, naked_narwhal, narwhal, noble_unicorn, pageant_baby_unicorn, queen_bee_unicorn, raccoonicorn, rainbow_mane, rainbow_unicorn, reanimation, red_pandacorn, silly_chilly_unicorn, single_unicorn, siren_unicorn, slothicorn, someone_else_s_baby_unicorn, souvenir_shop, stoner_unicorn, suburban_dadicorn, sugar_crash_unicorn, supernatural_selection, tech_supporticorn, the_bitchiest_unicorn, the_black_spot, total_stud_unicorn, tourist_trap, unicorgy, unicorn_speed, unicorn_tourist, unicorn_with_a_dragon_tattoo, unicorn_on_the_street_corner, unicorn_with_benefits, vanillacorn, vengeful_unicorn, wasted_white_unicorn, weeniecorn
```

> Текущая запись `basic_unicorn_card` и часть Baby-id имеют подозрительные названия/данные относительно типа; технически проходят структурный фильтр, но перед внешним плейтестом необходимо проверить каждую включаемую запись по виду/описанию/источнику карты. Фильтр «без effects» — необходимое, но не достаточное доказательство правиловой корректности.

## 5. Отложенные карты и эффекты

Для данного MVP отложены **все остальные активные записи каталога** (**202 записи** в указанном снимке), включая все карты с effects/reaction_rules, все Instant/Neigh, Magic, Upgrade, Downgrade, Magical Unicorn и Ultimate Unicorn, а также 41 запись `baby_unicorn`, у которой нет `source_zone: nursery_only` (это действия/прочие карты, не Baby для Nursery). Это намеренно более консервативно, чем вывод «kind живой» в историческом effect-coverage: наличие executor case не означает корректное end-to-end покрытие карты, trigger, UI или транзакции. Полные ids каждого отложенного типа приведены в разделе «Список отложенных карт» ниже.

В частности не включать до отдельного сквозного теста: `choice`, `choose_players`, `choose_card_type`, `force_play`, `scry`, `peek`, `copy_effects`, `conditional_loop`, `pass_hands`, `mega_shuffle`, `mill_until`, `draw_conditional`, `draw_until_limit`, `skip_turn`, `redirect_target`, `cancel` и непокрытые варианты `prevent`/`reactive_trigger`/`modify_hand_limit`; все незакрытые trigger-окна, enter-trigger карты/маски, Neigh/Super Neigh/Rewind/Protest, nested windows/sacrifice и continuation, swap/targeting, эффекты карты в Stable, таймерный resolve и hand-limit. Релизные open issues остаются open, этот документ не принимает их за исправленные.

### Список отложенных карт

Полный id-перечень 202 отложенных активных записей каталога на зафиксированном hash. Inactive/zero-count `intervention_instant` уже исключён из активной партии и не считается одной из 202.

```text
baby_unicorn (41): a_cute_attack, alphalist, baby_trap, baby_unicorn_card, beast_master_unicorn, black_market_baby_unicorn, blinding_light, bye_bye_baby_unicorn, cannibal_baby_unicorn, cutthroat_captain_unicorn, dark_matron_unicorn, dragon_skies, dumpster_baby_unicorn, eternal_youth_unicorn, eunuchorn, extremely_fertile_unicorn, flying_krampuscorn, free_candy_unicorn, grow_up, imaginary_friendicorn, kittencorn_in_heat, mama_unicorn, mother_goose_unicorn, nannycorn, nightmare_pact, nutcrackercorn, pied_pipercorn, safe_sex, shotgun_baby_unicorn, simple_gameplay, special_delivery, spray_bottle_of_youth, tasty_baby_unicorn, the_great_baby_heist, time_rift, unexpected_miracle_unicorn, unicorn_adoption_agency, unicorn_card, unicorn_shrinkray, unicorns_of_the_apocalypse, upside_down_baby_unicorn

downgrade (17): baby_monitor_downgrade, broken_stable_downgrade, pandamonium_downgrade, barbed_wire_downgrade, tiny_stable_downgrade, slowdown_downgrade, sadistic_ritual_downgrade, blinding_light_downgrade, anti_magic_bubble_downgrade, black_hole_downgrade, brain_freeze_downgrade, catastrophe_downgrade, grass_is_greener_downgrade, otter_pocalypse_downgrade, no_grazing_downgrade, unicorn_kidnapping_downgrade, unicorn_tax_downgrade

instant (9): bulletproof_vest_instant, destabilize_instant, simulation_instant, neigh_instant, super_neigh_instant, rewind_instant, absorb_and_reflect_instant, mimic_instant, unicorn_net

magic (30): lucky_streak_spell, unicorn_poison_spell, kick_spell, bold_theft_spell, redirection_spell, unicorn_swap_spell, targeted_destruction_spell, reset_button_spell, dirty_deal_spell, good_deal_spell, glistening_tornado_spell, unicorn_shrinker_spell, mystical_vortex_spell, two_for_one_spell, shake_up_spell, kiss_of_life_spell, archangels_blessing_spell, controlled_destruction_spell, growth_spell, carousel_spell, excavation_spell, rainbow_bridge_spell, spring_cleaning_spell, temporal_paradox_spell, time_rift_spell, definitely_not_two_spell, black_market_spell, unicorn_trap_spell, unicorns_forever_spell, unicornotopia_spell

magical_unicorn (70): rhinocorn_magic, refined_narwhal_magic, devious_narwhal_magic, narwhal_torpedo_magic, black_knight_unicorn_magic, massive_unicorn_magic, mermaid_unicorn_magic, zombie_unicorn_magic, chainsaw_unicorn_magic, fertile_unicorn_magic, annoying_flying_unicorn_magic, charming_narwhal_magic, queen_bee_unicorn_magic, greedy_flying_unicorn_magic, americorn_magic, magical_kitten_magic, llamacorn_magic, shark_unicorn_magic, rainbow_unicorn_magic, unicorn_killer_magic, corn_unicorn_magic, angel_unicorn_magic, majestic_flying_unicorn_magic, magical_flying_unicorn_magic, phoenix_unicorn_magic, sadistic_unicorn_magic, swift_flying_unicorn_magic, alluring_unicorn_magic, necromancer_unicorn_magic, oracle_unicorn_magic, dark_angel_unicorn_magic, mother_goose_unicorn_magic, forever_young_unicorn_magic, gamericorn_magic, cosmic_unicorn_magic, rescue_unicorn_magic, trainer_unicorn_magic, cosplay_unicorn_magic, legendary_flying_unicorn_magic, proudest_unicorn_magic, horniest_unicorn_magic, hypnocorn_magic, acadecorn_magic, twin_unicorns_magic, dingocorn_magic, mad_unicorn_magic, merciful_unicorn_magic, justice_unicorn_magic, fate_unicorn_magic, alchemist_unicorn_magic, trapper_unicorn_magic, pickpocket_unicorn_magic, patient_zero_unicorn_magic, traffic_cop_unicorn_magic, battering_ram_unicorn_magic, spy_unicorn_magic, prophet_unicorn_magic, sacrificial_lamb_unicorn_magic, sloth_unicorn_magic, foxicorn_magic, mama_unicorn_magic, nymph_unicorn_magic, nanny_unicorn_magic, parallel_universe_unicorn_magic, pied_piper_unicorn_magic, regifting_unicorn_magic, scary_pirate_unicorn_magic, trojan_unicorn_magic, traitor_unicorn_magic, hunger_unicorn_magic

ultimate_unicorn (16): elusive_ocelotcorn_ultimate, archangel_unicorn_ultimate, chronocorn_ultimate, nine_tailed_foxicorn_ultimate, artful_unicorn_ultimate, time_traveler_unicorn_ultimate, nuclear_scientist_unicorn_ultimate, game_master_unicorn_ultimate, progenitor_unicorn_ultimate, triumphant_unicorn_ultimate, level_90_unicorn_ultimate, frankenunicorn_ultimate, nightmare_unicorn_ultimate, puppeteer_unicorn_ultimate, shadow_unicorn_ultimate, reaper_unicorn_ultimate

upgrade (19): rainbow_aura_upgrade, rainbow_mane_upgrade, double_jump_upgrade, sparkling_bomb_upgrade, summoning_ritual_upgrade, unicorn_lasso_upgrade, neeeigh_upgrade, extra_tail_upgrade, rainbow_lasso_upgrade, toy_vending_machine_upgrade, horse_artillery_upgrade, caffeine_overdose_upgrade, controlled_chaos_upgrade, extra_life_upgrade, foresight_upgrade, glass_half_full_upgrade, imaginary_friendicorn_upgrade, protest_upgrade, nightmare_pact_upgrade
```

> Проверка выгрузки записала `gamericorn_magic`; перед финализацией id перечня нужно прогнать машинную сверку, а не полагаться на ручной перенос.

### Безопасное UI/runtime поведение отложенных карт

- Предпочтительный вариант для плейтестовой партии: карта **вообще отсутствует в доступной руке/колоде** из-за серверной allowlist-конфигурации.
- В браузерном каталоге предпросмотра/админки такая запись маркируется «Не реализовано в MVP», неразрешённые игровые кнопки выключены с причиной.
- Если отложенная карта всё же пришла из старого/внешнего state, серверный play/resolve обязан отвергнуть её явной машинной ошибкой до любых изменений руки/колоды/сброса/Stable/pending/revision/event; UI сохраняет карту и показывает понятное уведомление. Не подменять действие на no-op/успех, не выполнять только часть составного эффекта и не делать silent skip.
- Предварительная проверка эффекта сканирует всё дерево actions/choice/trigger/реакций до первой мутации; неизвестный kind/trigger и запрещённая вложенная реакция означают явный отказ всего действия, без частичного коммита.

## 6. Условия готовности плейтестового MVP

MVP готов к ограниченному плейтесту только после выполнения всех пунктов:

1. **Правила и конфиг:** серверная и клиентская валидация 2–8 игроков; корректные пороги 7/6; на столе видны все 8 мест; реальные ограничения/ошибки объяснены.
2. **Комнаты:** REST create/list/join/leave/start покрыты тестами. Проверить неизвестную комнату, дубль join, границы min/max, заполненную комнату, start ниже минимума, второй start, join после старта. Ограничить вместимость 8 и запрещать старт свыше 8. Семь человек — одна комната/партия, без ротации.
3. **Одна игра на весь стол:** запуск создаёт одну gameId для всех комнатных игроков; состояние начальной раздачи/начала игры приходит всем, включая инициатора; никакого отдельного game на каждом клиенте.
4. **Цикл партии:** 2-, 4- и 8-игроковые проходы по добору/розыгрышу Basic/концу хода; 6–8 игроков проверяют порог 6, 2–5 — 7; нечей ход/неверная фаза/повторный draw/игра после победы явно отвергаются без побочных эффектов.
5. **Пул:** в автоматических тестах построения колоды каждая включённая карта удовлетворяет allowlist-фильтру; Baby имеет Nursery flag, каждая карта ровно в одной зоне; запрещённые карты никогда не попадают игроку. Перед плейтестом сверить названия/описания 126 записей и фиксировать hash каталога.
6. **State/UI:** REST/socket после успешного хода сходятся по revision и зонам; клиенты соперников получают обновление; UI показывает победителя и блокирует дальнейший ход; reconnect возвращает актуальный state. Проверить desktop и 390×844.
7. **Открытые/отложенные действия:** тест на каждый запрещённый kind/trigger доказывает явный отказ с неизменным state; фронтенд показывает «Не реализовано в MVP»/недоступность, никаких немых пропусков.
8. **Независимые проверки:** целевые REST+socket E2E и каталожный тест; `npm test`, `npx tsc --noEmit`, `git diff --check` свежие и exit 0, плюс независимая проверка UI-сценария и согласование с владельцем проекта. Приёмка A.2a/effect-draw не закрывается этим MVP-документом: существующие записи аудита конфликтуют о текущем статусе, подтвердить точный код свежим запуском перед включением эффектов.

**Граница термина «готово»:** создание этого документа означает зафиксированные целевые критерии. Оно не означает, что вместимость уже валидируется, UI на 8 мест готов, allowlist внедрена, все списочные проверки пройдены или игра готова к релизу/плейтесту. См. текущие статусные доказательства и открытые blockers в `docs/PROJECT_MAP.md`, `docs/MEMORY.md` и указанных аудиторских отчётах.

## 7. Исходные расхождения, не сглаживать

- `docs/rule-readiness-audit.md` и свежий `PROJECT_MAP.md` говорят о незакрытом pre-draw/effect-draw пути и красном полном gate; отдельный `A2a-resolvePendingNow-effect-draw-audit.md` утверждает ограниченный ручной REST/socket сценарий как работающий (2 suites/7 tests на его локальном срезе). Это разные области/срезы; не выбирать оптимистичный вывод без нового запуска.
- В `Lobby.tsx` при создании комнаты не отправляется `maxPlayers` и API default 8; при отрисовке `seats` жёстко ограничены 6. `lobbyStore` не валидирует `maxPlayers`, `/api/game` отклоняет меньше 2, но в просмотренном маршруте нет верхней границы 8.
- Старый 6-игроковый QA отчёт от 05.11.2026 — исторический, его общий гейт 2 failed; он показывает удачные части стартовой раздачи/победы, но не является нынешней приёмкой.
- `effect-coverage.md` датирован 12.11.2026 и считает наличие исполнителя, а не корректность всего полного действия. Его метки «живой» не снимают предикат MVP «полный тестовый путь, state и UI».
