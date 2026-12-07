import type { GameData } from '../data';
import { readTowerAbilities, type TowerAbility } from './abilities';
import { Board, CELL_UNITS, type Cell } from './board';
import { findPath } from './path';
import {
  combineOptions,
  planCombine,
  planDowngrade,
  resolveKeepUpgrade,
  type Plan,
  type RecipeKind,
} from './progression';
import type { Rng } from './rng';
import type { EffectBody } from './effects';
import { planTabletCast, type TabletOperation } from './tablets';
import { procCoefficient } from './probability';
import {
  readHeroCatalog,
  listHeroActions,
  planHeroAction,
  adjustDraftOdds,
  type HeroState,
  type HeroPlan,
} from './hero';
import { configAbilities, DEFAULT_CONFIG, type RunConfig } from './config';
import { bump, emptyStats, type RunStats } from './stats';

// Gem TD's single-player loop, ported from addon_game_mode.lua (line numbers cite the VPK script):
// build five random gems, keep one (the rest become stones), then a wave walks the maze to the castle.
// After wave 50 the game goes endless: waves 51+ replay the list without a build phase until the castle
// falls, which then counts as a win.

export const TICK_HZ = 30;
export const DRAFT_SIZE = 5;
export const LAST_LEVEL = 50;
/** Total hero XP to reach levels 1..5 (SetCustomXPRequiredToReachNextLevel, line 774). */
const XP_FOR_LEVEL = [0, 250, 650, 1200, 1900];
/** One spawn per OnThink, which runs once a second (line 3279, returns 1). */
const SPAWN_TICKS = TICK_HZ;
/** Arrival radius around path7, checked once per OnThink (line 3762). */
const CASTLE_RADIUS = 400 / CELL_UNITS;
/** Extra castle damage range per ten levels (line 3504): damage = 1 + RandomInt(0, n). */
const CASTLE_DAMAGE_SPREAD = [2, 6, 10, 14, 18, 26, 34, 42, 50, 58];
/** Win streak lost per castle-HP point of a creep passing path_i (path_xishu_table, line 3634); 1 is the beacon. */
const PATH_STREAK = [0, 0.02, 0, 0.05, 0.1, 0.2, 0.4];
/** One step of the creeps-per-wave count per 50 win streak, never below 5 (WinStreakAdjust, line 12034). */
const STREAK_STEP = 50;
const MIN_WAVE_ENEMIES = 5;
/** Rare boss swaps rolled when the wave starts (start_shuaguai, line 6317): level, roll above, boss. */
const RARE_BOSSES: [number, number, string][] = [
  // shortcut: the original also forces this one late in the month (system date); offline only the roll applies.
  [20, 90, 'gemtd_yuediyang_boss'],
  [30, 90, 'gemtd_zard_boss_fly'],
  [40, 90, 'gemtd_gugubiao_boss_fly'],
  [50, 80, 'gemtd_roushan_boss_fly_jin'],
  [50, 90, 'gemtd_roushan_boss_fly_bojin'],
];
/** Bosses worth 3 or 5 extra kill score (OnEntityKilled, line 6402). */
const EXTRA_KILL: Record<string, number> = {
  gemtd_zard_boss_fly: 3,
  gemtd_kongxinnanguaren_boss: 3,
  gemtd_yuediyang_boss: 3,
  gemtd_gugubiao_boss_fly: 3,
  gemtd_nianshou_boss_fly: 3,
  gemtd_nanguaren_boss_fly: 3,
  gemtd_roushan_boss_fly_jin: 5,
  gemtd_roushan_boss_fly_bojin: 5,
};

export type Phase = 'build' | 'wave' | 'lost' | 'won';
/**
 * Aim modes a player can set per tower (GemTD's aim options). Closest is the original's
 * acquisition and keeps its target while it stays in range; every other mode re-aims before each
 * attack. First to exit uses the remaining distance along each creep's route.
 */
export const AIM = [
  'Closest',
  'First to exit',
  'Lowest HP',
  'Highest HP',
  'Lowest HP %',
  'Highest HP %',
] as const;
/** MVP damage bonus per level, in percent, and its cap (attack, line 3690). */
export const MVP_STEP = 10;
export const MVP_CAP = 100;
/** A buff or debuff currently on a tower or creep, for the inspector's status cards. */
export interface Status {
  /** Ability or modifier name, for display lookups and icons. */
  key: string;
  /** Buff (helps its holder) or debuff. */
  good: boolean;
  /** Effect lines in plain words, e.g. "+30 attack speed". */
  effects: string[];
  /** Seconds left, if it expires. */
  left?: number;
  /** Stack count or level, when it has one. */
  count?: number;
  /** Where it comes from: a tower name. */
  from?: string;
}
export interface Gem {
  id: number;
  name: string;
  cell: Cell;
  /** Ticks until the next attack, and the creep it is attacking. */
  cooldown: number;
  target: number | null;
  disabledUntil?: number;
  procReady?: Record<string, number>;
  level?: number;
  prd?: Record<string, number>;
  buffs?: Record<string, { expires: number; values: Record<string, number> }>;
  /** Natural Emerald copies up to three resolved VPK tower abilities from nearby ranged towers. */
  stolenAbilities?: TowerAbility[];
  /** AIM index; unset is Closest, the original's targeting. */
  aim?: number;
  /** Ordered to hold fire (Dota's stop): it attacks nothing until told to resume. */
  holdFire?: boolean;
}
export interface Creep {
  id: number;
  name: string;
  hp: number;
  maxHp: number;
  armor: number;
  /** Cells per tick. */
  speed: number;
  x: number;
  y: number;
  /** Index of the next point on its route. */
  step: number;
  fly: boolean;
  boss: boolean;
  /** Castle HP lost if it arrives. */
  damage: number;
  skills?: string[];
  shield?: { charges: number; expires: number; ready: number };
  blinkReady?: number;
  hasteUntil?: number;
  cleanse?: { damage: number; last: number };
  elite?: boolean;
  /** Last path point counted for win streak, vitality and theft (u.path_point, line 3622). */
  pathPoint?: number;
  prd?: Record<string, number>;
  /** Named VPK modifiers: repeated hits refresh a tier; different tiers stack. */
  modifiers?: Record<
    string,
    {
      expires: number;
      slow: number;
      armor: number;
      properties?: Record<string, number>;
      states?: string[];
      poison?: { damage: number; next: number; interval: number; source: number };
    }
  >;
}
/** `attack` is a tower's own landed attack; `split` an extra target of the same volley; `splash`
 * area damage around it; `dot` periodic damage (poison, fields); `effect` everything else. */
export type HitVia = 'attack' | 'split' | 'splash' | 'dot' | 'effect';
export type GameEvent =
  | {
      type: 'attack';
      from: number;
      to: number;
      damage: number;
      x: number;
      y: number;
      /** How the damage arrived; presentation only (projectiles, splash, ticks). */
      via: HitVia;
    }
  | { type: 'kill'; id: number; gold: number }
  /** A tablet (pedal) fired; its planned operations, for presentation. */
  | {
      type: 'tablet';
      from: number;
      target: number;
      operations: readonly TabletOperation[];
      /** Towers a howl buffed, for the rally effect. */
      allies: number[];
    }
  | { type: 'leak'; id: number; damage: number }
  /** The win streak moved the creeps-per-wave count (#text_win_streak_up / _down). */
  | { type: 'enemy-count'; count: number; delta: 1 | -1 };
export type Refusal = { ok: false; reason: string };
export type Check = { ok: true } | Refusal;

type Unit = Record<string, string>;
const num = (u: Unit, k: string) => Number(u[k] ?? 0);
/** Gem quality is the number of trailing 1s in its unit name (gemtd_b1 .. gemtd_b111111). */
export const qualityOf = (name: string) => name.length - name.replace(/1+$/, '').length;
export const isBasicGem = (name: string) => /^gemtd_[bdqegyrp]1{1,6}$/.test(name);

export class Game {
  phase: Phase = 'build';
  level = 1;
  castleHp: number;
  gold = 0;
  xp = 0;
  hero: HeroState = { selected: '', abilities: {}, cooldowns: {} };
  heroPosition: Cell = { x: 19, y: 19 };
  // shortcut: the hero's spawn facing is not in the VPK data; south is assumed until checked in the original.
  heroFacing = { x: 0, y: -1 };
  /** Light-pillar beacon (guangzhudaobiao, line 9232): ground creeps detour through it until the round ends. */
  beacon: Cell | null = null;
  private stoneLine: {
    left: number;
    next: number;
    at: Cell;
    dir: { x: number; y: number };
  } | null = null;
  private heroRoute: Cell[] = [];
  private pendingHero: { due: number; plan: Extract<HeroPlan, { ok: true }> } | null = null;
  private prayers: {
    color?: { color: number; chance: number };
    quality?: { quality: string; chance: number };
  } = {};
  private perfected = false;
  private swapTarget: number | null = null;
  private castleBuffs: Record<string, { amount: number; expires: number }> = {};
  /** Gems kept in earlier rounds plus this round's draft. */
  gems: Gem[] = [];
  stones = new Map<number, Cell>();
  /** Ids of this round's placed gems, in placement order. */
  draft: number[] = [];
  creeps: Creep[] = [];
  route: Cell[] = [];
  flyRoute: Cell[] = [];
  /** Events of the last tick, for the view; not part of the game state. */
  events: GameEvent[] = [];
  private toSpawn = 0;
  private spawnName = '';
  private nextSpawn = 0;
  private nextId = 1;
  private tabletUpgradeIn = 0;
  private time = 0;
  private waveTicks = 0;
  private waveDamage: Record<number, number> = {};
  private delayed: {
    due: number;
    source: number;
    sourceName: string;
    target: number;
    damage: number;
    remaining: number;
    radius: number;
    visited: number[];
    chainFrost?: boolean;
  }[] = [];
  private tabletCasts: {
    due: number;
    source: number;
    sourceName: string;
    operation: TabletOperation;
  }[] = [];
  private tabletFields: {
    expires: number;
    source: number;
    sourceName: string;
    operation: TabletOperation;
    next: Record<number, number>;
  }[] = [];
  private tabletReady: Record<number, number> = {};
  /** _G.win_streak: kills raise it, leaks and checkpoints lower it (WinStreakAdjust, line 12034). */
  winStreak: number;
  /** _G.wave_enemy_count: creeps per non-boss wave, 10 at the start, never below 5. */
  waveEnemyCount: number;
  /** _G.guai after start_shuaguai rewrote it: the creep each level 1..50 used, replayed by endless. */
  private waveNames: Record<number, string> = {};
  private runStats: RunStats;
  private readonly units: Record<string, Unit>;
  private readonly lua: Record<string, { value: unknown }>;
  private readonly abilitiesByUnit: Record<string, TowerAbility[]>;

  constructor(
    readonly data: GameData,
    readonly board: Board,
    private readonly rng: Rng,
    readonly config: Readonly<RunConfig> = DEFAULT_CONFIG,
  ) {
    this.units = (data.files['npc/units.json'] as { DOTAUnits: Record<string, Unit> }).DOTAUnits;
    this.lua = data.files['lua/addon_game_mode.json'] as Record<string, { value: unknown }>;
    this.abilitiesByUnit = readTowerAbilities(data);
    this.castleHp = this.luaValue<number>('gem_castle_hp');
    this.winStreak = this.luaValue<number>('win_streak');
    this.waveEnemyCount = this.luaValue<number>('wave_enemy_count');
    this.runStats = emptyStats(this.waveEnemyCount);
    if (config.hero)
      this.hero = {
        selected: config.hero,
        abilities: configAbilities(data, config),
        cooldowns: {},
      };
    for (const s of board.stones) this.stones.set(key(s), s);
    this.flyRoute = board.waypoints.map((w) => w.cell);
    this.route = this.findRoute() ?? [];
  }

  private luaValue<T>(name: string) {
    return this.lua[name].value as T;
  }
  /** False for aura-only towers and pedals: they never pick a target. */
  attacks(name: string) {
    const u = this.units[name];
    return !!u && u.AttackCapabilities !== 'DOTA_UNIT_CAP_NO_ATTACK' && num(u, 'AttackRate') > 0;
  }
  unit(name: string): Unit {
    return this.units[name];
  }

  abilities(name: string): readonly TowerAbility[] {
    return this.abilitiesByUnit[name] ?? [];
  }
  private gemAbilities(gem: Gem): readonly TowerAbility[] {
    return [...this.abilities(gem.name), ...(gem.stolenAbilities ?? [])];
  }

  private skills(name: string) {
    return Object.entries(this.units[name] ?? {})
      .filter(([k, v]) => /^Ability\d+$/.test(k) && v)
      .map(([, v]) => v);
  }
  private enemySkills(c: Creep) {
    return c.skills ?? this.skills(c.name);
  }
  private immune(c: Creep) {
    return this.enemySkills(c).includes('enemy_momian') || this.enraged;
  }
  /** MVP-max towers within 290 units (modifier_mvp_aura_friend, not on the caster). */
  private mvpAuras(g: Gem) {
    return this.gems.filter(
      (o) => o !== g && o.level === 10 && this.near(o.cell, g.cell, 290 / CELL_UNITS),
    ).length;
  }
  private near(a: Cell, b: Cell, radius: number) {
    return sq(a.x - b.x) + sq(a.y - b.y) <= sq(radius);
  }
  private allyFields(g: Gem) {
    const seen = new Set<string>();
    return this.gems.flatMap((source) =>
      this.gemAbilities(source).flatMap((a) => {
        if (a.kind !== 'field' || !a.ally || !this.near(source.cell, g.cell, a.radius)) return [];
        const key = a.multiple ? `${a.modifier}:${source.id}` : a.modifier;
        if (seen.has(key)) return [];
        seen.add(key);
        return [a];
      }),
    );
  }
  private towerProperty(g: Gem, property: string) {
    let bonus = this.allyFields(g).reduce((sum, a) => sum + (a.properties[property] ?? 0), 0);
    for (const [name, b] of Object.entries(g.buffs ?? {}))
      if (
        b.expires > this.time &&
        name === 'gemtd_hero_kuaisusheji' &&
        property === 'MODIFIER_PROPERTY_ATTACKSPEED_BONUS_CONSTANT'
      )
        bonus += b.values.attack_speed ?? 0;
    const howl = g.buffs?.modifier_howl_unit_datadriven;
    if (
      property === 'MODIFIER_PROPERTY_DAMAGEOUTGOING_PERCENTAGE' &&
      howl &&
      howl.expires > this.time
    )
      bonus += howl.values.damage;
    const range = g.buffs?.gemtd_hero_miaozhun;
    if (range && range.expires > this.time && property === 'MODIFIER_PROPERTY_ATTACK_RANGE_BONUS')
      bonus += range.values.juli;
    return bonus;
  }
  private towerState(g: Gem, state: string) {
    return this.allyFields(g).some((a) => a.states.includes(state));
  }
  /** Whether a creep is currently visible (not stealthed, or revealed by a True Sight tower). */
  isCreepVisible(c: Creep) {
    return this.visible(c);
  }
  private visible(c: Creep) {
    return (
      !this.enemySkills(c).includes('riki_permanent_invisibility') ||
      this.gems.some(
        (g) =>
          this.gemAbilities(g).some((a) => a.kind === 'trait' && a.name === 'tower_true_sight') &&
          this.near(g.cell, c, this.attackRange(g)),
      )
    );
  }
  attackRange(g: Gem) {
    return (
      (num(this.units[g.name], 'AttackRange') +
        this.towerProperty(g, 'MODIFIER_PROPERTY_ATTACK_RANGE_BONUS')) /
      CELL_UNITS
    );
  }

  /** Opal tiers stack; two emitters of the same modifier grant only one buff (VPK tooltips). */
  attackInterval(gem: Gem) {
    let bonus = 0;
    for (const a of this.gemAbilities(gem)) if (a.kind === 'speed') bonus += a.amount;
    const auras = new Set<string>();
    for (const source of this.gems)
      for (const a of this.gemAbilities(source)) {
        if (a.kind !== 'aura' || auras.has(a.modifier)) continue;
        if (sq(source.cell.x - gem.cell.x) + sq(source.cell.y - gem.cell.y) > sq(a.radius))
          continue;
        auras.add(a.modifier);
        bonus += a.amount;
      }
    // Dota's 100 base attack speed, capped at 700 since 7.20 (dota2.com/720).
    return (
      (num(this.units[gem.name], 'AttackRate') * 100) /
      Math.min(
        700,
        Math.max(
          20,
          100 + bonus + this.towerProperty(gem, 'MODIFIER_PROPERTY_ATTACKSPEED_BONUS_CONSTANT'),
        ),
      )
    );
  }

  creepStats(c: Creep) {
    let slow = 0;
    let armor = c.armor;
    let percent = 0,
      magicResist = num(this.units[c.name] ?? {}, 'MagicalResistance');
    let stopped = false,
      noHeal = false;
    for (const m of Object.values(c.modifiers ?? {})) {
      slow += m.slow;
      armor += m.armor;
      percent += m.properties?.MODIFIER_PROPERTY_MOVESPEED_BONUS_PERCENTAGE ?? 0;
      magicResist +=
        m.properties?.MODIFIER_PROPERTY_MAGICAL_RESISTANCE_BONUS ??
        m.properties?.MODIFIER_PROPERTY_MAGICAL_RESISTANCE_DECREPIFY_UNIQUE ??
        0;
      stopped ||= (m.states ?? []).some(
        (s) => s === 'MODIFIER_STATE_STUNNED' || s === 'MODIFIER_STATE_ROOTED',
      );
      noHeal ||= m.properties?.MODIFIER_PROPERTY_DISABLE_HEALING === 1;
    }
    for (const source of this.creeps)
      if (
        this.enemySkills(source).includes('enemy_high_armor') &&
        this.near(source, c, 500 / CELL_UNITS)
      )
        armor += 4;
    for (const source of this.creeps)
      if (this.enemySkills(source).includes('guai_xietong')) slow -= 150;
    if ((c.hasteUntil ?? 0) > this.time) percent += 50;
    if (this.enraged) percent += 100;
    // shortcut: assumes Dota's 100 movement-speed floor; verify against the original runtime before Classic certification.
    const speed = stopped
      ? 0
      : slow || percent
        ? Math.max(
            100 / CELL_UNITS / TICK_HZ,
            (c.speed + slow / CELL_UNITS / TICK_HZ) * (1 + percent / 100),
          )
        : c.speed;
    return { speed, armor, magicResist, noHeal, stopped };
  }

  private applyEffect(c: Creep, source: Gem, effect: EffectBody, tick: number, aura = false) {
    if (this.immune(c) && !effect.pierces) return;
    c.modifiers ??= {};
    const name = effect.multiple
      ? `${effect.modifier}:${source.id}:${aura ? 'field' : tick}`
      : effect.modifier;
    const old = c.modifiers[name];
    const interval = Math.max(1, Math.round(effect.interval * TICK_HZ));
    c.modifiers[name] = {
      expires:
        tick + Math.round((aura ? Math.max(0.1, effect.duration) : effect.duration) * TICK_HZ),
      slow: effect.properties.MODIFIER_PROPERTY_MOVESPEED_BONUS_CONSTANT ?? 0,
      armor: effect.properties.MODIFIER_PROPERTY_PHYSICAL_ARMOR_BONUS ?? 0,
      properties: effect.properties,
      states: effect.states,
      ...(effect.damage
        ? {
            poison: old?.poison ?? {
              damage: effect.damage,
              next: tick + interval,
              interval,
              source: source.id,
            },
          }
        : {}),
    };
  }

  private refreshFields(tick: number) {
    for (const g of this.gems)
      for (const a of this.gemAbilities(g))
        if (a.kind === 'field' && !a.ally)
          for (const c of this.creeps)
            if (
              this.near(g.cell, c, a.radius) &&
              !(a.excludeAncients && this.units[c.name]?.IsAncient === '1')
            )
              this.applyEffect(c, g, a, tick, true);
  }

  get heroLevel() {
    return XP_FOR_LEVEL.filter((xp) => this.xp >= xp).length;
  }

  heroActions() {
    return listHeroActions(this.data, this.hero);
  }
  /** Sandbox only: in a normal run the loadout is fixed by the run config. */
  configureHero(selected: string, abilities: Record<string, number>): Check {
    if (!this.config.sandbox)
      return { ok: false, reason: 'The hero and skills are fixed for this run.' };
    if (this.phase !== 'build' || this.draft.length > 0 || this.pendingHero)
      return { ok: false, reason: 'Choose a hero between drafts.' };
    const catalog = readHeroCatalog(this.data);
    if (
      !catalog.heroes[selected] ||
      !abilities ||
      typeof abilities !== 'object' ||
      Array.isArray(abilities)
    )
      return { ok: false, reason: 'Invalid hero profile.' };
    const defs = (
      this.data.files['npc/abilities.json'] as {
        DOTAAbilities: Record<string, { MaxLevel?: string }>;
      }
    ).DOTAAbilities;
    const normalized: Record<string, number> = {};
    for (const [key, level] of Object.entries(abilities)) {
      const name = catalog.abilities[key] ?? key;
      if (
        !Object.values(catalog.abilities).includes(name) ||
        !Number.isInteger(level) ||
        level < 1 ||
        level > Number(defs[name]?.MaxLevel ?? 1)
      )
        return { ok: false, reason: 'Invalid hero skill or level.' };
      normalized[name] = level;
    }
    this.hero = { selected, abilities: normalized, cooldowns: { ...this.hero.cooldowns } };
    return { ok: true };
  }
  moveHero(cell: Cell): Check {
    if (
      !this.board.inside(cell) ||
      !Number.isInteger(cell.x) ||
      !Number.isInteger(cell.y) ||
      this.phase === 'lost' ||
      this.phase === 'won'
    )
      return { ok: false, reason: 'Invalid destination.' };
    if (this.pendingHero) return { ok: false, reason: 'The hero is casting.' };
    this.syncMaze();
    const path = findPath(
      { x: Math.round(this.heroPosition.x), y: Math.round(this.heroPosition.y) },
      cell,
      this.blocked,
    );
    if (!path) return { ok: false, reason: 'No route for the hero.' };
    this.heroRoute = path.slice(1);
    return { ok: true };
  }
  private heroContext(target?: number) {
    const gem = this.gems.find((g) => g.id === target);
    const stone = target !== undefined && target < 0 ? this.stones.get(-target) : undefined;
    return {
      gold: this.gold,
      phase: this.phase,
      buildReady: this.draft.length >= 5,
      castleHp: this.castleHp,
      castleMaxHp: this.luaValue<number>('gem_castle_hp_max'),
      ...(gem
        ? {
            target: {
              id: gem.id,
              attackDamage: num(this.units[gem.name], 'AttackDamageMin'),
              friendly: true,
              slab: gem.name.includes('shiban'),
              owned: true,
            },
          }
        : stone
          ? { target: { id: target!, attackDamage: 0, friendly: true, owned: true } }
          : {}),
    };
  }
  canHeroAction(action: string, target?: number, point?: Cell, tick = this.time): Check {
    if (this.phase === 'lost' || this.phase === 'won' || this.pendingHero)
      return { ok: false, reason: 'Hero action unavailable.' };
    const plan = planHeroAction(
      this.data,
      this.hero,
      action,
      { ...this.heroContext(target), point },
      tick,
      1,
    );
    if (!plan.ok) return plan;
    if (
      point &&
      (!this.board.inside(point) || !Number.isInteger(point.x) || !Number.isInteger(point.y))
    )
      return { ok: false, reason: 'Invalid target cell.' };
    if (plan.effect.kind === 'stoneLine' && this.stoneLine)
      return { ok: false, reason: 'The stone line is still being built.' };
    if (plan.effect.kind === 'beacon') {
      const refusal = this.beaconRefusal(plan.effect.point);
      if (refusal) return { ok: false, reason: refusal };
    }
    // No hero unit stands on the board here, so skills cast at any range.
    const gem = this.gems.find((g) => g.id === target);
    if (
      plan.effect.kind === 'swapNearbyStone' &&
      gem &&
      !Array.from(this.stones.values()).some((s) => this.near(s, gem.cell, 192 / CELL_UNITS))
    )
      return { ok: false, reason: 'No normal stone is close to this tower.' };
    return { ok: true };
  }
  /** guangzhudaobiao's placement checks, in the original's order. */
  private beaconRefusal(p: Cell) {
    const kind = this.board.kind(p);
    if (kind === 'no-build' || kind === 'outside') return 'Unable to build here';
    if (this.creeps.some((c) => this.near(c, p, 192 / CELL_UNITS))) return 'Unable to build here';
    if (this.friendlyAt(p)) return 'Unable to build here';
    if (kind === 'waypoint') return 'Unable to build here';
    if (!this.findRoute(undefined, p)) return 'Blocked if build here';
    return null;
  }
  /** A friendly unit on a cell: stone, tower or beacon (no hero unit stands on this board). */
  private friendlyAt(c: Cell) {
    return this.stoneAt(c) || !!this.gemAt(c) || (this.beacon?.x === c.x && this.beacon?.y === c.y);
  }
  castHero(action: string, target: number | undefined, tick: number, point?: Cell): Check {
    const check = this.canHeroAction(action, target, point, tick);
    if (!check.ok) return check;
    let roll = 1;
    if (action === 'gemtd_hero_huichun') {
      const level = this.hero.abilities[action];
      roll = this.rng.int(1, [10, 13, 15, 16][level - 1]);
    }
    const plan = planHeroAction(
      this.data,
      this.hero,
      action,
      { ...this.heroContext(target), point },
      tick,
      roll,
    );
    if (!plan.ok) return plan;
    this.gold -= plan.cost;
    this.runStats.goldSpent += plan.cost;
    bump(this.runStats.heroCasts, action);
    this.hero.cooldowns[action] = plan.cooldownUntil;
    this.pendingHero = { due: tick + 6, plan };
    this.heroRoute = [];
    return { ok: true };
  }
  private heroStep(tick: number) {
    if (this.pendingHero && this.pendingHero.due <= tick) {
      const { effect } = this.pendingHero.plan;
      this.pendingHero = null;
      if (effect.kind === 'heal')
        this.castleHp = Math.min(
          this.luaValue<number>('gem_castle_hp_max'),
          this.castleHp + effect.amount,
        );
      else if (effect.kind === 'castleBuff')
        this.castleBuffs[effect.buff] = { amount: effect.amount, expires: tick + effect.duration };
      else if (effect.kind === 'prayer') {
        if (effect.color !== undefined)
          this.prayers.color = { color: effect.color, chance: effect.chance };
        if (effect.quality !== undefined)
          this.prayers.quality = { quality: effect.quality, chance: effect.chance };
      } else if (effect.kind === 'rewindDraft') {
        this.gems = this.gems.filter((g) => !this.draft.includes(g.id));
        this.draft = [];
        this.route = this.findRoute() ?? this.route;
      } else if (effect.kind === 'beacon') {
        // The new beacon replaces the old one; the original re-checks the route when it lands.
        const p = { x: effect.point.x, y: effect.point.y };
        const previous = this.beacon;
        this.beacon = null;
        this.beacon = this.beaconRefusal(p) ? previous : p;
        this.route = this.findRoute() ?? this.route;
      } else if (effect.kind === 'stoneLine') {
        // gemtd_hero_shitou (line 8818): from the hero's cell, one stone per 0.2 s along its facing.
        this.stoneLine = {
          left: effect.count,
          next: tick,
          at: {
            x: Math.floor(this.heroPosition.x + 0.5),
            y: Math.floor(this.heroPosition.y + 0.5),
          },
          dir: { ...this.heroFacing },
        };
      } else if (effect.kind === 'towerBuff') {
        const target = this.gems.find((g) => g.id === effect.target);
        if (target) {
          target.buffs ??= {};
          target.buffs[effect.ability] = { expires: tick + effect.duration, values: effect.values };
        }
      } else if (effect.kind === 'swap') {
        if (
          this.swapTarget !== null &&
          this.heroTargetCell(this.swapTarget) &&
          this.heroTargetCell(effect.target)
        ) {
          const a = { ...this.heroTargetCell(this.swapTarget)! },
            b = { ...this.heroTargetCell(effect.target)! };
          if (this.swapTarget >= 0 || effect.target >= 0) {
            this.moveHeroTarget(this.swapTarget, b);
            this.moveHeroTarget(effect.target, a);
          }
          this.swapTarget = null;
        } else this.swapTarget = effect.target;
      } else if (effect.kind === 'swapNearbyStone') {
        const target = this.gems.find((g) => g.id === effect.target);
        const stone =
          target &&
          Array.from(this.stones.values()).find((s) =>
            this.near(s, target.cell, effect.radius / CELL_UNITS),
          );
        if (target && stone) {
          const previous = { ...target.cell };
          this.stones.delete(key(stone));
          target.cell = { ...stone };
          this.stones.set(key(previous), previous);
        }
      } else if (effect.kind === 'whirlwind') {
        const ring = [
          [-1, 1],
          [-1, 0],
          [-1, -1],
          [0, -1],
          [1, -1],
          [1, 0],
          [1, 1],
          [0, 1],
        ];
        const targets = ring
          .map(([x, y]) => ({
            x: Math.round(effect.point.x) + x,
            y: Math.round(effect.point.y) + y,
          }))
          .flatMap((cell) => {
            const gem = this.gemAt(cell);
            return gem && !gem.name.includes('shiban')
              ? [{ id: gem.id, cell }]
              : this.stoneAt(cell)
                ? [{ id: -key(cell), cell }]
                : [];
          });
        for (const t of targets) if (t.id < 0) this.stones.delete(-t.id);
        targets.forEach((t, i) => {
          const cell = targets[(i + 1) % targets.length].cell;
          if (t.id < 0) this.stones.set(key(cell), { ...cell });
          else this.gems.find((g) => g.id === t.id)!.cell = { ...cell };
        });
      } else if (effect.kind === 'lastStand') {
        const target = this.gems.find((g) => g.id === effect.target);
        if (target) {
          const defs = (
            this.data.files['npc/abilities.json'] as {
              DOTAAbilities: Record<string, { AbilityValues: { attack_plus: string } }>;
            }
          ).DOTAAbilities;
          const values = defs[
            `gemtd_hero_beishuiyizhan_unit${effect.level}`
          ].AbilityValues.attack_plus
            .split(/\s+/)
            .map(Number);
          const index = Math.min(
            4,
            Math.floor((this.luaValue<number>('gem_castle_hp_max') - this.castleHp) / 20),
          );
          target.buffs ??= {};
          target.buffs.gemtd_hero_beishuiyizhan = {
            expires: tick + 60 * TICK_HZ,
            values: { damage: values[index] },
          };
        }
      }
    }
    let distance = 500 / CELL_UNITS / TICK_HZ;
    while (distance > 0 && this.heroRoute.length) {
      const point = this.heroRoute[0],
        dx = point.x - this.heroPosition.x,
        dy = point.y - this.heroPosition.y,
        d = Math.sqrt(dx * dx + dy * dy);
      if (d > 0) this.heroFacing = { x: dx / d, y: dy / d };
      if (d <= distance) {
        this.heroPosition = { ...point };
        this.heroRoute.shift();
        distance -= d;
      } else {
        this.heroPosition = {
          x: this.heroPosition.x + (dx / d) * distance,
          y: this.heroPosition.y + (dy / d) * distance,
        };
        distance = 0;
      }
    }
  }
  private stoneLineStep(tick: number) {
    const line = this.stoneLine;
    if (!line || tick < line.next) return;
    line.at = {
      x: Math.floor(line.at.x + line.dir.x + 0.5),
      y: Math.floor(line.at.y + line.dir.y + 0.5),
    };
    line.left--;
    const c = line.at;
    const kind = this.board.kind(c);
    // build_1_stone (line 8906) with can_remove_stone = false: any refusal ends the line.
    const ok =
      kind !== 'no-build' &&
      kind !== 'outside' &&
      !this.creeps.some((e) => this.near(e, c, 96 / CELL_UNITS)) &&
      !this.friendlyAt(c) &&
      kind !== 'waypoint' &&
      !!this.findRoute(c);
    if (ok) {
      this.stones.set(key(c), { ...c });
      this.route = this.findRoute() ?? this.route;
    } else if (this.stoneAt(c)) {
      // Running into a normal stone turns it into a random basic gem that stays on the board.
      const quality = this.rollQuality();
      const types = this.luaValue<Record<string, string>>('gem_tower_basic');
      const name = types[this.rng.int(1, Object.keys(types).length)] + quality;
      this.stones.delete(key(c));
      this.gems.push({ id: this.nextId++, name, cell: { ...c }, cooldown: 0, target: null });
    }
    if (ok && line.left > 0) line.next = tick + Math.round(0.2 * TICK_HZ);
    else this.stoneLine = null;
  }
  private heroTargetCell(id: number) {
    return id < 0 ? this.stones.get(-id) : this.gems.find((g) => g.id === id)?.cell;
  }
  private moveHeroTarget(id: number, cell: Cell) {
    if (id < 0) {
      this.stones.delete(-id);
      this.stones.set(key(cell), { ...cell });
    } else {
      const gem = this.gems.find((g) => g.id === id);
      if (gem) gem.cell = { ...cell };
    }
  }
  gemAt(c: Cell) {
    return this.gems.find((g) => g.cell.x === c.x && g.cell.y === c.y);
  }
  stoneAt(c: Cell) {
    return this.stones.has(key(c));
  }
  /** A stone or a gem that is not a tablet (shiban). Read only after syncMaze(). */
  private blocked = (x: number, y: number) => this.occupancy[y * 64 + x] !== 0;

  // ---- Maze occupancy: a typed grid rebuilt from stones/gems/beacon on demand ----
  // Rebuilding from the source of truth (instead of patching it at every mutation) keeps it exact
  // whatever code moves stones or gems; it is a few hundred writes, far cheaper than one search.
  private occupancy = new Uint8Array(64 * 64);
  private occupancyNext = new Uint8Array(64 * 64);
  private mazeSignature = '';
  private mazeCount = 0;
  private blockCount = 0;
  private routeMemo: { block: number; beacon: string; route: Cell[] | null } | null = null;
  private probeMemo: {
    maze: number;
    cell: number;
    grid: Uint8Array;
    beacon: string;
    route: Cell[] | null;
  } | null = null;

  /**
   * Increments whenever stones, gems (placement, removal, move, merge, rename) or the beacon
   * change. Not part of the game state; views use it to cache maze-derived work.
   */
  get mazeVersion() {
    this.syncMaze();
    return this.mazeCount;
  }

  private syncMaze() {
    const next = this.occupancyNext;
    next.fill(0);
    for (const k of this.stones.keys()) next[k] = 1;
    let signature = `${this.stones.size};${this.beacon ? key(this.beacon) : 0}`;
    for (const g of this.gems) {
      if (!g.name.includes('shiban')) next[key(g.cell)] = 1;
      signature += `;${g.id},${g.name},${key(g.cell)}`;
    }
    let blockChanged = false;
    const cur = this.occupancy;
    for (let i = 0; i < cur.length; i++)
      if (cur[i] !== next[i]) {
        blockChanged = true;
        break;
      }
    if (blockChanged) {
      this.occupancy = next;
      this.occupancyNext = cur;
      this.blockCount++;
    }
    if (blockChanged || signature !== this.mazeSignature) {
      this.mazeSignature = signature;
      this.mazeCount++;
    }
  }

  /** Ground route through every waypoint (find_all_path, line 6873), or null when any leg is cut. */
  private findRoute(extra?: Cell, beacon = this.beacon): Cell[] | null {
    this.syncMaze();
    // The route is a pure function of the blocked cells and the waypoints, so an unchanged
    // occupancy grid (e.g. keep turning draft gems into stones) reuses the last search exactly.
    const beaconKey = beacon ? `${beacon.x},${beacon.y}` : '';
    const memo = this.routeMemo;
    if (!extra && memo && memo.block === this.blockCount && memo.beacon === beaconKey)
      return copyRoute(memo.route);
    const route = this.searchRoute(extra, beacon);
    if (!extra) this.routeMemo = { block: this.blockCount, beacon: beaconKey, route };
    return extra ? route : copyRoute(route);
  }

  /** canBuild's route probe, memoised per (cell, mazeVersion) so repeated HUD checks are free. */
  private probe(c: Cell) {
    const maze = this.mazeVersion;
    const cell = key(c);
    let p = this.probeMemo;
    if (!p || p.maze !== maze || p.cell !== cell) {
      const grid = this.occupancy.slice();
      grid[cell] = 1;
      const beacon = this.beacon ? `${this.beacon.x},${this.beacon.y}` : '';
      p = this.probeMemo = { maze, cell, grid, beacon, route: this.findRoute(c) };
    }
    return p;
  }

  private searchRoute(extra: Cell | undefined, beacon: Cell | null): Cell[] | null {
    const occupancy = this.occupancy;
    const ek = extra ? key(extra) : -1;
    const blocked = extra
      ? (x: number, y: number) => y * 64 + x === ek || occupancy[y * 64 + x] !== 0
      : (x: number, y: number) => occupancy[y * 64 + x] !== 0;
    const route: Cell[] = [];
    // With a beacon the first leg runs path1 -> beacon -> path2 (find_all_path, line 6908).
    const w = beacon ? [this.flyRoute[0], beacon, ...this.flyRoute.slice(1)] : this.flyRoute;
    for (let i = 0; i + 1 < w.length; i++) {
      const leg = findPath(w[i], w[i + 1], blocked);
      if (!leg) return null;
      route.push(...(i ? leg.slice(1) : leg));
    }
    return route;
  }

  // ---- Build phase (gemtd_build_stone, line 4884) ----

  canBuild(c: Cell): Check {
    if (this.pendingHero) return { ok: false, reason: 'The hero is casting.' };
    const no = (reason: string): Refusal => ({ ok: false, reason });
    if (this.phase !== 'build') return no('You can only build between waves.');
    if (this.draft.length >= DRAFT_SIZE)
      return no('All five gems are placed. Keep one to start the wave.');
    const kind = this.board.kind(c);
    if (kind === 'outside' || kind === 'waypoint' || kind === 'no-build')
      return no('Unable to build here');
    if (this.gemAt(c) || (this.beacon?.x === c.x && this.beacon?.y === c.y))
      return no('Unable to build here');
    if (!this.probe(c).route) return no('Blocked if build here');
    return { ok: true };
  }

  /**
   * After a build, the probe's route is the new route when the blocked cells now equal the probe's
   * grid (old maze plus the built cell) and the beacon is unchanged; otherwise search again.
   */
  private routeAfterBuild(c: Cell) {
    this.syncMaze();
    const p = this.probeMemo;
    const beacon = this.beacon ? `${this.beacon.x},${this.beacon.y}` : '';
    if (
      p?.route &&
      p.cell === key(c) &&
      p.beacon === beacon &&
      p.grid.every((v, i) => v === this.occupancy[i])
    )
      this.routeMemo = { block: this.blockCount, beacon, route: p.route };
    return this.findRoute();
  }

  build(c: Cell): Check {
    const check = this.canBuild(c);
    if (!check.ok) return check;
    this.stones.delete(key(c)); // building on a stone replaces it (line 4960)
    // Quality from the hero level's odds table (gem_gailv), then a uniform type (gem_tower_basic).
    let quality = this.rollQuality();
    if (this.prayers.quality) {
      if (!this.perfected) {
        const prayerRoll = this.rng.int(1, 100);
        quality = adjustDraftOdds({ color: 1, quality }, this.prayers.quality, prayerRoll).quality;
        if (prayerRoll < this.prayers.quality.chance) this.perfected = true;
      }
    }
    const types = this.luaValue<Record<string, string>>('gem_tower_basic');
    let color = this.rng.int(1, Object.keys(types).length);
    if (this.prayers.color)
      color = adjustDraftOdds({ color, quality }, this.prayers.color, this.rng.int(1, 100)).color;
    this.prayers = {};
    const name = types[color] + quality;
    const gem: Gem = { id: this.nextId++, name, cell: { ...c }, cooldown: 0, target: null };
    this.gems.push(gem);
    this.draft.push(gem.id);
    this.route = this.routeAfterBuild(c) ?? this.route;
    return { ok: true };
  }

  private rollQuality() {
    const roll = this.rng.int(1, 100);
    let quality = '1';
    let best = 0;
    for (const [per, lv] of Object.entries(
      this.luaValue<Record<string, Record<string, string>>>('gem_gailv')[this.heroLevel] ?? {},
    ))
      if (roll > Number(per) && best <= Number(per)) [best, quality] = [Number(per), lv];
    return quality;
  }

  canRemove(c: Cell): Check {
    if (this.pendingHero) return { ok: false, reason: 'The hero is casting.' };
    if (this.phase !== 'build' || this.draft.length >= DRAFT_SIZE)
      return { ok: false, reason: 'Stones can only be removed while placing gems.' };
    if (!this.stoneAt(c)) return { ok: false, reason: 'Only stones can be removed.' };
    return { ok: true };
  }

  /** gemtd_remove (line 5570): clears a stone during the build phase. */
  remove(c: Cell): Check {
    const check = this.canRemove(c);
    if (!check.ok) return check;
    this.stones.delete(key(c));
    this.route = this.findRoute() ?? this.route;
    return { ok: true };
  }

  /**
   * Name the kept gem becomes with `upgrade` extra quality steps, or a refusal. Two identical draft
   * gems allow +1 and four allow +2 (line 5190).
   */
  keepResult(id: number, upgrade: 0 | 1 | 2): { ok: true; name: string } | Refusal {
    if (this.pendingHero) return { ok: false, reason: 'The hero is casting.' };
    const gem = this.gems.find((g) => g.id === id);
    if (this.phase !== 'build' || !gem || !this.draft.includes(id))
      return { ok: false, reason: 'Only a gem placed this round can be kept.' };
    if (this.draft.length < DRAFT_SIZE) return { ok: false, reason: 'Place all five gems first.' };
    if (upgrade === 0) return { ok: true, name: gem.name };
    const same = this.draft.filter(
      (d) => this.gems.find((g) => g.id === d)!.name === gem.name,
    ).length;
    if (same < (upgrade === 1 ? 2 : 4))
      return {
        ok: false,
        reason: `Needs ${upgrade === 1 ? 'two' : 'four'} identical gems this round.`,
      };
    const plan = resolveKeepUpgrade(this.data, this, id, upgrade);
    return plan.ok ? { ok: true, name: plan.result } : plan;
  }

  /** choose_stone (line 5601): keep one draft gem, turn the others into stones, start the wave. */
  keep(id: number, upgrade: 0 | 1 | 2): Check {
    const result = this.keepResult(id, upgrade);
    if (!result.ok) return result;
    for (const d of this.draft) {
      if (d === id) continue;
      const g = this.gems.find((g) => g.id === d)!;
      this.stones.set(key(g.cell), g.cell);
    }
    this.gems = this.gems.filter((g) => g.id === id || !this.draft.includes(g.id));
    this.gems.find((g) => g.id === id)!.name = result.name;
    bump(this.runStats.kept, result.name);
    this.draft = [];
    this.route = this.findRoute() ?? this.route;
    this.startWave();
    return { ok: true };
  }

  combineOptions(id: number) {
    return combineOptions(this.data, this, id);
  }

  canCombine(id: number, kind: RecipeKind, result: string, cell?: Cell): Check {
    if (this.pendingHero) return { ok: false, reason: 'The hero is casting.' };
    const plan = planCombine(this.data, this, id, kind, result);
    if (!plan.ok) return plan;
    if (plan.placement === 'separate') {
      if (!cell) return { ok: false, reason: 'Select an empty cell for the tablet.' };
      const type = this.board.kind(cell);
      if (
        (type !== 'open' && type !== 'stone') ||
        this.gemAt(cell) ||
        this.stoneAt(cell) ||
        !Number.isInteger(cell.x) ||
        !Number.isInteger(cell.y)
      )
        return { ok: false, reason: 'Tablets need an empty buildable cell.' };
      if (this.creeps.some((c) => sq(c.x - cell.x) + sq(c.y - cell.y) <= sq(192 / CELL_UNITS)))
        return { ok: false, reason: 'An enemy is too close to the tablet placement.' };
    }
    return { ok: true };
  }

  combine(id: number, kind: RecipeKind, result: string, cell?: Cell): Check {
    const check = this.canCombine(id, kind, result, cell);
    if (!check.ok) return check;
    const plan = planCombine(this.data, this, id, kind, result);
    if (!plan.ok) return plan;
    this.applyProgression(plan, id, cell);
    return { ok: true };
  }

  canDowngrade(id: number): Check {
    if (this.pendingHero) return { ok: false, reason: 'The hero is casting.' };
    const p = planDowngrade(this.data, this, id, 1);
    return p.ok ? { ok: true } : p;
  }
  canHammer(id: number): Check {
    if (!this.hero.abilities.gemtd_hero_fengbaozhichui)
      return { ok: false, reason: 'Needs the Fixed Hammer hero skill.' };
    if (this.pendingHero) return { ok: false, reason: 'The hero is casting.' };
    const p = planDowngrade(this.data, this, id, 1, true);
    return p.ok ? { ok: true } : p;
  }
  /**
   * Fixed Hammer: downgrade one level and keep. The hero skill lists 250/150/100/75 gold, but the
   * downgrade ability that charges it has no cost value, so the original's CostGold never charges.
   */
  hammer(id: number): Check {
    const check = this.canHammer(id);
    if (!check.ok) return check;
    const plan = planDowngrade(this.data, this, id, 1, true);
    if (!plan.ok) return plan;
    this.applyProgression(plan, id);
    return { ok: true };
  }
  downgrade(id: number): Check {
    const check = this.canDowngrade(id);
    if (!check.ok) return check;
    const plan = planDowngrade(this.data, this, id, this.rng.int(1, 100));
    if (!plan.ok) return plan;
    this.applyProgression(plan, id);
    return { ok: true };
  }

  private applyProgression(plan: Extract<Plan, { ok: true }>, id: number, cell?: Cell) {
    const s = this.runStats;
    if (plan.kind === 'downgrade') bump(s.kept, plan.result);
    else if (plan.kind !== 'keep') {
      bump(s.combined, plan.result);
      if (plan.kind === 'draft' || plan.kind === 'secret') bump(s.draftCombined, plan.result);
      if (plan.kind === 'tablet-upgrade') s.tabletUpgrades++;
    }
    const anchor = this.gems.find((g) => g.id === id)!;
    const position = plan.placement === 'separate' ? cell! : anchor.cell;
    const stolenAbilities =
      plan.result === 'gemtd_tianranzumulv'
        ? this.naturalEmeraldAbilities(plan.consume, position)
        : [];
    const level = Math.min(
      10,
      this.gems
        .filter((g) => plan.consume.includes(g.id))
        .reduce((sum, g) => sum + (g.level ?? 0), 0),
    );
    for (const g of this.gems)
      if (
        plan.kind !== 'tablet-upgrade' &&
        plan.consume.includes(g.id) &&
        (g.id !== id || plan.placement === 'separate')
      )
        this.stones.set(key(g.cell), g.cell);
    this.gems = this.gems.filter((g) => !plan.consume.includes(g.id));
    this.gems.push({
      id: plan.placement === 'separate' ? this.nextId++ : id,
      name: plan.result,
      cell: { ...position },
      cooldown: 0,
      target: null,
      level,
      ...(stolenAbilities.length ? { stolenAbilities } : {}),
    });
    if (plan.endDraft) this.draft = [];
    this.route = this.findRoute() ?? this.route;
    if (plan.endDraft) this.startWave();
    if (plan.kind === 'tablet' || plan.kind === 'tablet-upgrade') this.tabletUpgradeIn = TICK_HZ;
  }

  /** Natural Emerald (combine lines 9566-9611): copy three distinct pool abilities nearby. */
  private naturalEmeraldAbilities(consumed: number[], position: Cell): TowerAbility[] {
    const pool = this.luaValue<string[]>('stealable_ability_pool');
    const candidates = this.gems.filter(
      (g) =>
        !consumed.includes(g.id) &&
        g.name !== 'gemtd_tianranzumulv' &&
        this.units[g.name]?.AttackCapabilities === 'DOTA_UNIT_CAP_RANGED_ATTACK' &&
        this.near(g.cell, position, 220 / CELL_UNITS),
    );
    const options = candidates.flatMap((g) =>
      pool
        .filter((name) => this.skills(g.name).includes(name))
        .flatMap((name) => this.gemAbilities(g).filter((ability) => ability.name === name)),
    );
    const picked: TowerAbility[] = [];
    for (let attempts = 0; options.length && attempts < 100 && picked.length < 3; attempts++) {
      const ability = options[this.rng.int(1, options.length) - 1];
      if (!picked.some((a) => a.name === ability.name)) picked.push(ability);
    }
    return picked;
  }

  // ---- Wave (start_shuaguai, line 6261; spawning in OnThink, line 3346) ----

  /** UpdateGuaiLevel (line 13692): endless waves replay the wave list from the start. */
  get guaiLevel() {
    return this.level > LAST_LEVEL ? this.level - LAST_LEVEL : this.level;
  }
  /**
   * The creep the coming (or current) wave spawns, for the HUD's wave preview. Some levels have a
   * second creep chosen at random when the wave starts (`guai[level + 100]`); both are listed.
   */
  get wavePreview(): { names: string[]; count: number } {
    const guai = this.luaValue<Record<string, string>>('guai');
    const level = this.guaiLevel;
    const names = this.waveNames[level]
      ? [this.waveNames[level]]
      : [guai[level], guai[level + 100]].filter((n): n is string => !!n);
    if (this.phase === 'wave' && this.spawnName) names.splice(0, names.length, this.spawnName);
    const count = names[0]?.includes('boss') ? 1 : this.waveEnemyCount;
    return { names, count };
  }
  /**
   * Creeps still to spawn this wave, for the view's tunnel approach: how many, the ticks until the
   * next one (after the latest step), the ticks between them, and their speed in cells per tick.
   * Read-only; the variant some levels swap in at random is not known until it spawns.
   */
  get spawning(): {
    name: string;
    count: number;
    next: number;
    every: number;
    speed: number;
  } | null {
    if (this.phase !== 'wave' || this.toSpawn <= 0) return null;
    return {
      name: this.spawnName,
      count: this.toSpawn,
      next: Math.max(0, this.nextSpawn - this.time),
      every: SPAWN_TICKS,
      speed: this.speedOf(this.spawnName),
    };
  }
  /** Set a tower's aim mode (AIM index). */
  setAim(id: number, mode: number): Check {
    const gem = this.gems.find((g) => g.id === id);
    if (!gem) return { ok: false, reason: 'No tower to aim.' };
    if (gem.name.includes('shiban')) return { ok: false, reason: 'Pedals do not attack.' };
    if (!Number.isInteger(mode) || mode < 0 || mode >= AIM.length)
      return { ok: false, reason: 'Unknown aim mode.' };
    if (mode === 0) delete gem.aim;
    else gem.aim = mode;
    return { ok: true };
  }

  /**
   * Order a tower to hold fire or resume (Dota's stop and attack orders), e.g. to steer the wave's
   * MVP award to another tower.
   */
  setHold(id: number, hold: boolean): Check {
    const gem = this.gems.find((g) => g.id === id);
    if (!gem) return { ok: false, reason: 'No tower to order.' };
    if (gem.name.includes('shiban')) return { ok: false, reason: 'Pedals do not attack.' };
    if (hold) gem.holdFire = true;
    else delete gem.holdFire;
    return { ok: true };
  }

  /** Buffs and debuffs on a tower: MVP, ally auras and fields, hero buffs, disarm. Read-only. */
  towerStatuses(g: Gem): Status[] {
    const out: Status[] = [];
    if (g.level)
      out.push({
        key: 'mvp',
        good: true,
        count: g.level,
        effects: [`+${Math.min(MVP_CAP, g.level * MVP_STEP)}% damage`],
      });
    const maxed = this.mvpAuras(g);
    if (maxed)
      out.push({ key: 'mvp_aura', good: true, count: maxed, effects: [`+${100 * maxed}% damage`] });
    const auras = new Set<string>();
    for (const source of this.gems)
      for (const a of this.gemAbilities(source)) {
        if (a.kind !== 'aura' || auras.has(a.modifier) || !this.near(source.cell, g.cell, a.radius))
          continue;
        auras.add(a.modifier);
        out.push({
          key: a.name,
          good: true,
          effects: [`+${a.amount} attack speed`],
          from: source.name,
        });
      }
    const seen = new Set<string>();
    for (const source of this.gems)
      for (const a of this.gemAbilities(source)) {
        if (a.kind !== 'field' || !a.ally || !this.near(source.cell, g.cell, a.radius)) continue;
        const key = a.multiple ? `${a.modifier}:${source.id}` : a.modifier;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({
          key: a.modifier,
          good: true,
          effects: [...propertyLines(a.properties), ...a.states.map(stateLine)],
          from: source.name,
        });
      }
    for (const [name, b] of Object.entries(g.buffs ?? {}))
      if (b.expires > this.time)
        out.push({
          key: name,
          good: true,
          effects: Object.entries(b.values).map(([k, v]) => `${k.replaceAll('_', ' ')} ${v}`),
          left: (b.expires - this.time) / TICK_HZ,
        });
    if (g.holdFire) out.push({ key: 'hold', good: false, effects: ['Not attacking'] });
    if ((g.disabledUntil ?? 0) > this.time)
      out.push({
        key: 'disarmed',
        good: false,
        effects: ['Cannot attack'],
        left: (g.disabledUntil! - this.time) / TICK_HZ,
      });
    return out;
  }

  /** Buffs and debuffs on a creep: modifiers from towers and pedals, shields, auras, rage. */
  creepStatuses(c: Creep): Status[] {
    const out: Status[] = [];
    if (this.enraged)
      out.push({ key: 'enraged', good: true, effects: ['+100% move speed', 'Immune to magic'] });
    for (const [name, m] of Object.entries(c.modifiers ?? {})) {
      const effects = [
        ...(m.slow ? [`${m.slow} move speed`] : []),
        ...(m.armor ? [`${m.armor} armor`] : []),
        ...propertyLines(m.properties ?? {}).filter(
          (l) => !/move speed$|armor$/.test(l) || !(m.slow || m.armor),
        ),
        ...(m.states ?? []).map(stateLine),
        ...(m.poison
          ? [`${m.poison.damage} magic damage every ${(m.poison.interval / TICK_HZ).toFixed(1)}s`]
          : []),
      ];
      const source = m.poison ? this.gems.find((g) => g.id === m.poison!.source) : undefined;
      out.push({
        key: name.split(':')[0],
        good: false,
        effects,
        left: Math.max(0, m.expires - this.time) / TICK_HZ,
        ...(source ? { from: source.name } : {}),
      });
    }
    if (c.shield && c.shield.charges > 0 && c.shield.expires > this.time)
      out.push({
        key: 'enemy_zheguang',
        good: true,
        count: c.shield.charges,
        effects: [`Blocks ${c.shield.charges} more hits`],
        left: (c.shield.expires - this.time) / TICK_HZ,
      });
    if ((c.hasteUntil ?? 0) > this.time)
      out.push({
        key: 'runrunrun',
        good: true,
        effects: ['+50% move speed'],
        left: (c.hasteUntil! - this.time) / TICK_HZ,
      });
    const guards = this.creeps.filter(
      (o) => this.enemySkills(o).includes('enemy_high_armor') && this.near(o, c, 500 / CELL_UNITS),
    ).length;
    if (guards)
      out.push({
        key: 'enemy_high_armor',
        good: true,
        count: guards,
        effects: [`+${4 * guards} armor`],
      });
    return out;
  }

  /**
   * What wave `level` sends, for the upcoming-waves panel: the creep (or its random variants), count,
   * base HP (null in endless, where spawn rolls it), armor, speed in cells per second, castle damage
   * range (null: a boss, fatal) and skills. Read-only; the rare boss rolls only show once rolled.
   */
  wavePlan(level: number) {
    const guaiLevel = level > LAST_LEVEL ? level - LAST_LEVEL : level;
    const guai = this.luaValue<Record<string, string>>('guai');
    let names = this.waveNames[guaiLevel]
      ? [this.waveNames[guaiLevel]]
      : [guai[guaiLevel], guai[guaiLevel + 100]].filter((n): n is string => !!n);
    if (level === this.level && this.phase === 'wave' && this.spawnName) names = [this.spawnName];
    const name = names[0],
      u = this.units[name];
    const boss = name.includes('boss') || name.includes('tester');
    const difficulty =
      this.luaValue<Record<string, number>>('gem_difficulty')[this.config.difficulty];
    const speedFactor =
      this.luaValue<Record<string, number>>('gem_difficulty_speed')[this.config.difficulty];
    const spread =
      CASTLE_DAMAGE_SPREAD[Math.min(Math.floor(level / 10), CASTLE_DAMAGE_SPREAD.length - 1)];
    return {
      level,
      names,
      count: boss ? 1 : this.waveEnemyCount,
      boss,
      fly: name.includes('fly'),
      hp: level > LAST_LEVEL ? null : Math.max(1, Math.floor(num(u, 'StatusHealth') * difficulty)),
      armor: num(u, 'ArmorPhysical'),
      speed:
        ((num(u, 'MovementSpeed') * speedFactor) / CELL_UNITS) * (level > LAST_LEVEL ? 1.8 : 1),
      leak: level % 10 === 0 ? null : ([1, 1 + spread] as const),
      skills: [
        ...new Set([
          ...this.skills(name),
          ...(this.luaValue<Record<string, string[]>>('guai_ability')[guaiLevel] ?? []),
        ]),
      ],
    };
  }

  /** A creep's own abilities (VPK skills plus any the wave grants). */
  creepSkills(c: Creep) {
    return this.enemySkills(c);
  }

  /** Damage each tower has dealt this wave, by tower id (read-only view for the damage meter). */
  get damageThisWave(): Readonly<Record<number, number>> {
    return this.waveDamage;
  }
  /** Rage aura from the castle (enemy_crazy, line 3304): +100% speed and magic immunity. */
  get enraged() {
    return this.phase === 'wave' && this.waveTicks > 181 * TICK_HZ;
  }

  private startWave() {
    this.phase = 'wave';
    this.perfected = false;
    this.waveTicks = 0;
    this.waveDamage = {};
    this.delayed = [];
    // start_shuaguai (line 6291) rewrites _G.guai[level] for levels 1..50: the alternate creep, then
    // the rare bosses. Endless waves read _G.guai[level - 50], so they replay the same choices.
    if (this.level <= LAST_LEVEL) {
      const guai = this.luaValue<Record<string, string>>('guai');
      let name = guai[this.level];
      if (guai[this.level + 100] && this.rng.int(1, 2) === 1) name = guai[this.level + 100];
      for (const [level, above, boss] of RARE_BOSSES)
        if (level === this.level && this.rng.int(1, 100) > above) name = boss;
      this.waveNames[this.level] = name;
    }
    const name =
      this.waveNames[this.guaiLevel] ??
      this.luaValue<Record<string, string>>('guai')[this.guaiLevel];
    this.spawnName = name;
    // _G.guai_count = wave_enemy_count; a boss spawn subtracts 100, so a boss wave is one creep.
    this.toSpawn = name.includes('boss') || name.includes('tester') ? 1 : this.waveEnemyCount;
    this.nextSpawn = 0;
  }

  private spawn() {
    let name = this.spawnName;
    if ([35, 36, 38].includes(this.guaiLevel) && this.rng.int(1, 100) > 50) name += '1';
    const u = this.units[name] ?? this.units[this.spawnName];
    const difficulty =
      this.luaValue<Record<string, number>>('gem_difficulty')[this.config.difficulty];
    const elite = !name.includes('boss') && !name.includes('tester') && this.rng.int(1, 400) === 1;
    let hp =
      num(u, 'StatusHealth') *
      difficulty *
      (elite ? ((51 - Math.min(this.level, 50)) / 50) * 6 + 2 : 1);
    const speed = this.speedOf(name);
    const skills = new Set([
      ...this.skills(name),
      ...(this.luaValue<Record<string, string[]>>('guai_ability')[this.guaiLevel] ?? []),
    ]);
    if (this.level > LAST_LEVEL) {
      // Endless creeps (line 3415): two random guai_50_ability skills, then near-unkillable HP.
      // Offline there is no weekly word_object theme, so the original's no-theme branch applies.
      if (name.includes('fly')) hp /= 3;
      const pool = this.luaValue<string[]>('guai_50_ability');
      for (let i = 0; i < 2; i++) {
        const skill = pool[this.rng.int(1, pool.length) - 1];
        if (skill === 'enemy_momian') hp /= 5;
        if (skill === 'enemy_wumian') hp /= 3;
        skills.add(skill);
      }
      hp = hp > 10000 ? 999999999 : hp * 100000;
    }
    hp = Math.max(1, Math.floor(hp));
    const damage =
      this.level % 10 === 0
        ? 100
        : 1 + this.rng.int(0, CASTLE_DAMAGE_SPREAD[Math.floor(this.level / 10)]);
    const start = this.flyRoute[0];
    this.creeps.push({
      id: this.nextId++,
      name,
      hp,
      maxHp: hp,
      armor: num(u, 'ArmorPhysical'),
      speed,
      x: start.x,
      y: start.y,
      step: 1,
      fly: name.includes('fly'),
      boss: name.includes('boss'),
      damage,
      elite,
      skills: [...skills],
    });
    this.toSpawn--;
  }

  /** Spawn movement speed in cells per tick, before modifiers; endless creeps run 1.8 times faster. */
  private speedOf(name: string) {
    const u = this.units[name] ?? this.units[this.spawnName];
    const factor =
      this.luaValue<Record<string, number>>('gem_difficulty_speed')[this.config.difficulty];
    const speed = (num(u, 'MovementSpeed') * factor) / CELL_UNITS / TICK_HZ;
    return this.level > LAST_LEVEL ? speed * 1.8 : speed;
  }

  private move(c: Creep) {
    const route = c.fly ? this.flyRoute : this.route;
    let left = this.creepStats(c).speed;
    while (left > 0 && c.step < route.length) {
      const t = route[c.step];
      const dx = t.x - c.x;
      const dy = t.y - c.y;
      const d = Math.sqrt(dx * dx + dy * dy);
      if (d <= left) {
        c.x = t.x;
        c.y = t.y;
        c.step++;
        left -= d;
        this.waypointEffects(c, t);
      } else {
        c.x += (dx / d) * left;
        c.y += (dy / d) * left;
        left = 0;
      }
    }
  }

  /**
   * Creep movement timer (line 3613): at path2..path6, or the beacon (point 1), and only the next
   * point in order (u.path_point + 1), the win streak drops by damage times path_xishu_table,
   * then vitality and theft resolve. A creep spawned with a beacon on the board starts counting at
   * 0, so fliers (which skip the beacon) then never count a point.
   */
  private waypointEffects(c: Creep, point: Cell) {
    c.pathPoint ??= this.beacon ? 0 : 1;
    const at = (p: Cell) => p.x === point.x && p.y === point.y;
    const index =
      !c.fly && this.beacon && at(this.beacon)
        ? 1
        : this.board.waypoints.findIndex((w, i) => i >= 1 && i <= 5 && at(w.cell)) + 1;
    if (index < 1 || c.pathPoint + 1 !== index) return;
    c.pathPoint = index;
    this.addStreak(-this.castleDamage(c) * PATH_STREAK[index]);
    const skills = this.enemySkills(c);
    if (skills.includes('enemy_jili') && !c.modifiers?.modifier_tower_jihan_buff) {
      const recovered = Math.floor(c.maxHp * 0.2) * (c.fly ? 0.5 : 1);
      c.hp = Math.min(c.maxHp, c.hp + recovered);
    }
    if (skills.includes('enemy_thief')) {
      const kept = Math.floor(this.gold * 0.99);
      this.runStats.goldStolen += this.gold - kept;
      this.gold = kept;
    }
  }

  /** u.damage: bosses hit for their HP percentage, rounded up (AdjustBossAttackDamage, line 12245). */
  private castleDamage(c: Creep) {
    return c.boss ? Math.ceil((100 * c.hp) / c.maxHp) : c.damage;
  }

  private addStreak(amount: number) {
    this.winStreak += amount;
    this.adjustStreak();
  }
  /** WinStreakAdjust (line 12034): at most one step per call; OnThink also calls it every second. */
  private adjustStreak() {
    if (this.winStreak >= STREAK_STEP) {
      this.winStreak -= STREAK_STEP;
      this.waveEnemyCount++;
      this.runStats.maxWaveEnemyCount = Math.max(
        this.runStats.maxWaveEnemyCount,
        this.waveEnemyCount,
      );
      this.events.push({ type: 'enemy-count', count: this.waveEnemyCount, delta: 1 });
    }
    if (this.winStreak <= -STREAK_STEP) {
      this.winStreak += STREAK_STEP;
      this.waveEnemyCount = Math.max(MIN_WAVE_ENEMIES, this.waveEnemyCount - 1);
      this.events.push({ type: 'enemy-count', count: this.waveEnemyCount, delta: -1 });
    }
  }

  private enemyThink(c: Creep, tick: number) {
    if (c.step <= 1 || this.creepStats(c).stopped) return;
    const skills = this.enemySkills(c);
    if (
      skills.includes('enemy_zheguang') &&
      (!c.shield || c.shield.charges === 0 || c.shield.expires <= tick) &&
      (!c.shield || c.shield.ready <= tick) &&
      this.rng.int(1, 100) <= 20
    )
      c.shield = { charges: 7, expires: tick + 60 * TICK_HZ, ready: tick + 5 * TICK_HZ };
    else if (
      skills.includes('enemy_shanshuo') &&
      (c.blinkReady ?? 0) <= tick &&
      this.rng.int(1, 100) <= 10
    ) {
      const route = c.fly ? this.flyRoute : this.route;
      const index = Math.min(route.length - 1, c.step + Math.ceil(route.length / 35));
      c.x = route[index].x;
      c.y = route[index].y;
      c.step = index + 1;
      c.blinkReady = tick + 12 * TICK_HZ;
    } else if (
      skills.includes('runrunrun') &&
      (c.hasteUntil ?? 0) <= tick &&
      this.rng.int(1, 100) <= 20
    )
      c.hasteUntil = tick + 20 * TICK_HZ;
  }

  private roll(
    chance: number,
    entity: { prd?: Record<string, number> },
    key: string,
    pseudo = false,
  ) {
    if (chance >= 100) return true;
    if (chance <= 0) return false;
    if (!pseudo) return this.rng.int(1, 100) <= chance;
    entity.prd ??= {};
    const failures = entity.prd[key] ?? 0;
    const hit = this.rng.u32() / 4294967296 < Math.min(1, procCoefficient(chance) * (failures + 1));
    entity.prd[key] = hit ? 0 : failures + 1;
    return hit;
  }

  private scriptEffect(
    g: Gem,
    target: Creep,
    raw: number,
    fn: string,
    args: Record<string, string>,
    tick: number,
  ) {
    if (fn === 'jn_D3_00') {
      if (!this.creeps.includes(target)) return;
      this.delayed.push({
        due: tick,
        source: g.id,
        sourceName: g.name,
        target: target.id,
        damage: Number(args.Damage),
        remaining: Number(args.Count),
        radius: Number(args.Radius) / CELL_UNITS,
        visited: [],
      });
    } else if (fn === 'Shock') {
      const targets = [
        target,
        ...this.creeps
          .filter(
            (c) =>
              c !== target &&
              !this.immune(c) &&
              this.visible(c) &&
              this.near(target, c, 1000 / CELL_UNITS),
          )
          .sort(
            (a, b) =>
              sq(b.x - target.x) + sq(b.y - target.y) - (sq(a.x - target.x) + sq(a.y - target.y)) ||
              a.id - b.id,
          ),
      ].slice(0, 5);
      for (const c of targets) this.hurt(c, 4000, 'magical', g.id);
    } else if (fn === 'ranjin') {
      if (this.rng.int(1, 100) < 15)
        for (const c of [...this.creeps])
          if (this.near(target, c, 400 / CELL_UNITS)) this.hurt(c, raw * 20, 'magical', g.id);
    } else if (fn === 'gazeNew' || fn === 'shihua') {
      g.procReady ??= {};
      if ((g.procReady[fn] ?? 0) > tick) return;
      g.procReady[fn] = tick + 5 * TICK_HZ;
      const targets = [...this.creeps]
        .sort(
          (a, b) =>
            sq(a.x - g.cell.x) + sq(a.y - g.cell.y) - (sq(b.x - g.cell.x) + sq(b.y - g.cell.y)) ||
            a.id - b.id,
        )
        .slice(0, 5 + Math.floor((g.level ?? 0) / 2));
      for (const c of targets)
        this.applyEffect(
          c,
          g,
          {
            modifier: 'modifier_medusa_stone_gaze_stone',
            duration: 2.5,
            properties: {},
            states: ['MODIFIER_STATE_STUNNED'],
            damage: 0,
            interval: 0,
            multiple: false,
            pierces: true,
          },
          tick,
        );
    }
  }

  private delayedEffects(tick: number) {
    const due = this.delayed.filter((e) => e.due <= tick);
    this.delayed = this.delayed.filter((e) => e.due > tick);
    for (const e of due) {
      const source = this.gems.find((g) => g.id === e.source && g.name === e.sourceName);
      const c = this.creeps.find((c) => c.id === e.target);
      if (!source || !c) continue;
      this.hurt(c, e.damage, 'magical', source.id);
      if (e.chainFrost)
        this.applyEffect(
          c,
          source,
          {
            modifier: 'modifier_chain_frost_slow',
            duration: 5,
            properties: { MODIFIER_PROPERTY_MOVESPEED_BONUS_PERCENTAGE: -60 },
            states: [],
            damage: 0,
            interval: 0,
            multiple: false,
            pierces: true,
          },
          tick,
        );
      const visited = [...e.visited, c.id];
      if (e.remaining <= 1) continue;
      const next = this.creeps
        .filter(
          (n) =>
            !visited.includes(n.id) &&
            !this.immune(n) &&
            this.visible(n) &&
            this.near(c, n, e.radius),
        )
        .sort(
          (a, b) => sq(a.x - c.x) + sq(a.y - c.y) - (sq(b.x - c.x) + sq(b.y - c.y)) || a.id - b.id,
        )[0];
      if (next)
        this.delayed.push({
          ...e,
          due: tick + Math.round(0.2 * TICK_HZ),
          target: next.id,
          remaining: e.remaining - 1,
          visited,
        });
    }
  }

  private tabletStep(tick: number) {
    if (tick % 3 === 0)
      for (const g of this.gems) {
        const plan = planTabletCast(
          this.data,
          g.name,
          { ...g.cell, cooldownUntil: this.tabletReady[g.id] },
          this.creeps,
          tick,
        );
        if (!plan.ok) continue;
        this.tabletReady[g.id] = plan.cooldownUntil;
        const allies: number[] = [];
        this.events.push({
          type: 'tablet',
          from: g.id,
          target: plan.target,
          operations: plan.plans,
          allies,
        });
        for (const operation of plan.plans) {
          if (operation.modifier === 'modifier_howl_unit_datadriven') {
            for (const ally of this.gems)
              if (
                this.near(g.cell, ally.cell, operation.radius!) &&
                this.units[ally.name]?.AttackCapabilities === 'DOTA_UNIT_CAP_RANGED_ATTACK'
              ) {
                allies.push(ally.id);
                ally.buffs ??= {};
                ally.buffs[operation.modifier] = {
                  expires: tick + operation.duration!,
                  values: { damage: operation.damagePct! },
                };
              }
          } else if (operation.modifier?.startsWith('modifier_acid_spray')) {
            this.tabletFields.push({
              expires: tick + operation.duration!,
              source: g.id,
              sourceName: g.name,
              operation,
              next: {},
            });
          } else if (operation.modifier === 'modifier_torrent_slow_debuff_datadriven') {
            this.tabletCasts.push({
              due: tick + operation.delay!,
              source: g.id,
              sourceName: g.name,
              operation,
            });
          } else if (operation.kind === 'targets' || operation.kind === 'bounce') {
            this.tabletStun(g, { ...operation, target: operation.target ?? plan.target }, tick);
          } else if (operation.kind === 'line') {
            this.tabletFields.push({
              expires: tick + operation.duration!,
              source: g.id,
              sourceName: g.name,
              operation,
              next: {},
            });
          } else if (operation.kind === 'area') {
            for (const c of this.creeps)
              if (
                this.near({ x: operation.x!, y: operation.y! }, c, operation.radius!) &&
                (!this.immune(c) || operation.magicImmune)
              )
                this.tabletModifier(c, g, operation, tick);
          }
        }
        this.triggerChainFrost(g, plan.target, plan.triggerChainFrost, tick);
      }
    const casts = this.tabletCasts.filter((cast) => cast.due <= tick);
    this.tabletCasts = this.tabletCasts.filter((cast) => cast.due > tick);
    for (const cast of casts) {
      const source = this.gems.find((g) => g.id === cast.source && g.name === cast.sourceName);
      if (!source) continue;
      const op = cast.operation;
      for (const c of [...this.creeps])
        if (this.near({ x: op.x!, y: op.y! }, c, op.radius!) && !this.immune(c)) {
          this.hurt(c, op.damage!, 'magical', source.id);
          this.applyEffect(
            c,
            source,
            {
              modifier: op.modifier!,
              duration: op.duration! / TICK_HZ,
              properties: { MODIFIER_PROPERTY_MOVESPEED_BONUS_PERCENTAGE: op.slowPct! },
              states: [],
              damage: 0,
              interval: 0,
              multiple: false,
              pierces: false,
            },
            tick,
          );
          this.applyEffect(
            c,
            source,
            {
              modifier: 'modifier_torrent_stun',
              duration: op.stun! / TICK_HZ,
              properties: {},
              states: ['MODIFIER_STATE_STUNNED'],
              damage: 0,
              interval: 0,
              multiple: false,
              pierces: false,
            },
            tick,
          );
        }
    }
    this.tabletFields = this.tabletFields.filter(
      (field) =>
        field.expires > tick &&
        this.gems.some((g) => g.id === field.source && g.name === field.sourceName),
    );
    for (const field of this.tabletFields) {
      const source = this.gems.find((g) => g.id === field.source)!;
      const op = field.operation;
      for (const c of this.creeps) {
        const key = `${op.modifier}:${source.id}`;
        const inField =
          op.kind === 'line'
            ? this.inTabletLine(source.cell, op, c)
            : this.near({ x: op.x!, y: op.y! }, c, op.radius!);
        if (inField) {
          if (op.kind === 'line') this.tabletModifier(c, source, op, tick);
          if (op.kind === 'line') continue;
          c.modifiers ??= {};
          c.modifiers[key] = { expires: tick + 1, slow: 0, armor: op.armor! };
          field.next[c.id] ??= tick + TICK_HZ;
          if (field.next[c.id] <= tick) {
            this.hurt(c, op.damage!, 'physical', source.id, 'dot');
            field.next[c.id] += TICK_HZ;
          }
        } else {
          delete c.modifiers?.[key];
          delete field.next[c.id];
        }
      }
    }
  }

  private inTabletLine(origin: Cell, op: TabletOperation, c: Creep) {
    const dx = op.x! - origin.x,
      dy = op.y! - origin.y;
    const length = Math.sqrt(dx * dx + dy * dy) || 1;
    const along = ((c.x - origin.x) * dx + (c.y - origin.y) * dy) / length;
    return (
      along >= 0 &&
      along <= op.distance! &&
      Math.abs((c.x - origin.x) * dy - (c.y - origin.y) * dx) / length <= op.radius!
    );
  }

  private tabletModifier(c: Creep, source: Gem, op: TabletOperation, tick: number) {
    this.applyEffect(
      c,
      source,
      {
        modifier: op.modifier!,
        duration: op.duration! / TICK_HZ,
        properties: {
          ...(op.slowPct === undefined
            ? {}
            : { MODIFIER_PROPERTY_MOVESPEED_BONUS_PERCENTAGE: op.slowPct }),
          ...(op.mr === undefined
            ? {}
            : { MODIFIER_PROPERTY_MAGICAL_RESISTANCE_DECREPIFY_UNIQUE: op.mr }),
          ...(op.incomingDamagePct === undefined
            ? {}
            : { MODIFIER_PROPERTY_INCOMING_DAMAGE_PERCENTAGE: op.incomingDamagePct }),
        },
        states: [],
        damage: 0,
        interval: 0,
        multiple: false,
        pierces: !!op.magicImmune,
      },
      tick,
    );
  }

  private tabletStun(source: Gem, op: TabletOperation, tick: number) {
    const start = this.creeps.find((c) => c.id === op.target);
    if (!start) return;
    const targets: Creep[] = [];
    let current = start;
    while (current && targets.length < (op.kind === 'targets' ? op.limit! : op.bounces! + 1)) {
      targets.push(current);
      const candidates = this.creeps
        .filter(
          (c) =>
            !targets.includes(c) &&
            (op.kind === 'targets'
              ? this.near({ x: op.x!, y: op.y! }, c, op.radius!)
              : this.near(current, c, op.distance!)),
        )
        .sort(
          (a, b) =>
            sq(a.x - current.x) + sq(a.y - current.y) - sq(b.x - current.x) - sq(b.y - current.y) ||
            a.id - b.id,
        );
      current = candidates[0]!;
    }
    for (const c of targets)
      this.applyEffect(
        c,
        source,
        {
          modifier: op.modifier ?? 'modifier_new_cask',
          duration: op.stun! / TICK_HZ,
          properties: {},
          states: ['MODIFIER_STATE_STUNNED'],
          damage: 0,
          interval: 0,
          multiple: false,
          pierces: !!op.magicImmune,
        },
        tick,
      );
  }

  /** TriggerShiban and chain_frost.lua: one nearby chain-frost tower wins the level roll. */
  private triggerChainFrost(
    tablet: Gem,
    target: number,
    trigger: { radius: number; chance: number },
    tick: number,
  ) {
    let count = 1;
    for (const tower of this.gems
      .filter(
        (g) =>
          this.near(g.cell, tablet.cell, trigger.radius) &&
          this.gemAbilities(g).some((a) => a.kind === 'trait' && a.name === 'tower_chain_frost'),
      )
      .sort((a, b) => a.id - b.id)) {
      if (this.rng.int(1, 100 * count) <= trigger.chance) {
        this.delayed.push({
          due: tick,
          source: tower.id,
          sourceName: tower.name,
          target,
          damage: 12000,
          remaining: 11,
          radius: 1000 / CELL_UNITS,
          visited: [],
          chainFrost: true,
        });
        return;
      }
      count++;
    }
  }

  private attack(g: Gem, tick: number, distances: Map<Creep, number>) {
    if (g.cooldown > 0) g.cooldown--;
    const u = this.units[g.name];
    if (!this.attacks(g.name)) return;
    if ((g.disabledUntil ?? 0) > tick) return;
    if (g.holdFire) {
      g.target = null;
      return;
    }
    const protectedTower = this.towerState(g, 'MODIFIER_STATE_MAGIC_IMMUNE');
    if (
      !protectedTower &&
      this.creeps.some(
        (c) =>
          this.enemySkills(c).includes('guai_jiaoxieguanghuan') &&
          this.near(g.cell, c, 150 / CELL_UNITS),
      )
    ) {
      g.disabledUntil = tick + TICK_HZ;
      return;
    }
    const range = this.attackRange(g);
    const dist2 = (c: Creep) => sq(c.x - g.cell.x) + sq(c.y - g.cell.y);
    const aim = g.aim ?? 0;
    // Closest keeps its target while it can; other aim modes re-aim when ready to attack.
    let target =
      aim === 0 || g.cooldown > 0
        ? this.creeps.find((c) => c.id === g.target && dist2(c) <= range * range && this.visible(c))
        : undefined;
    if (!target) {
      const mode = aim;
      let best = Infinity;
      for (const c of this.creeps) {
        const d = dist2(c);
        if (d > range * range || !this.visible(c)) continue;
        const share = c.hp / c.maxHp;
        let remaining = 0;
        if (mode === 1) {
          const cached = distances.get(c);
          if (cached !== undefined) remaining = cached;
          else {
            const route = c.fly ? this.flyRoute : this.route;
            let previous: Cell = c;
            for (let i = c.step; i < route.length; i++) {
              const point = route[i];
              remaining += Math.sqrt(sq(point.x - previous.x) + sq(point.y - previous.y));
              previous = point;
            }
            distances.set(c, remaining);
          }
        }
        const v = [d, remaining, c.hp, -c.hp, share, -share][mode];
        if (v < best) [best, target] = [v, c];
      }
    }
    g.target = target?.id ?? null;
    if (!target) {
      g.cooldown = Math.max(0, g.cooldown);
      return;
    }
    if (g.cooldown > 0) return;
    const bonus = this.gemAbilities(g).reduce(
      (n, a) => n + (a.kind === 'damage' ? a.amount : 0),
      0,
    );
    const lastStand = g.buffs?.gemtd_hero_beishuiyizhan;
    let raw =
      this.rng.int(num(u, 'AttackDamageMin'), num(u, 'AttackDamageMax')) * (1 + bonus / 100) +
      (lastStand && lastStand.expires > tick ? lastStand.values.damage : 0);
    raw *= 1 + this.towerProperty(g, 'MODIFIER_PROPERTY_DAMAGEOUTGOING_PERCENTAGE') / 100;
    for (const a of this.gemAbilities(g))
      if (a.kind === 'critical' && this.roll(a.chance, g, a.name, a.pseudo)) raw *= a.multiplier;
    const crit = g.buffs?.gemtd_hero_baoji;
    if (crit && crit.expires > tick && this.roll(10, g, 'hero_crit', true))
      raw *= crit.values.baoji / 100;
    if (
      !protectedTower &&
      this.enemySkills(target).includes('enemy_bukeqinfan') &&
      this.roll(50, target, 'untouchable', true)
    )
      g.disabledUntil = tick + TICK_HZ;
    const additional = this.gemAbilities(g).find((a) => a.kind === 'split');
    const splitTargets =
      additional?.kind === 'split'
        ? this.creeps
            .filter((c) => c !== target && dist2(c) <= range * range && this.visible(c))
            .sort((a, b) => dist2(a) - dist2(b) || a.id - b.id)
            .slice(0, additional.count)
        : [];
    const landed = this.hurt(target, raw, 'physical', g.id, 'attack');
    const link = g.buffs?.gemtd_hero_lianjie;
    if (landed && link && link.expires > tick) {
      const farthest = this.creeps
        .filter((c) => c !== target && !this.immune(c))
        .sort(
          (a, b) =>
            sq(b.x - target.x) + sq(b.y - target.y) - sq(a.x - target.x) - sq(a.y - target.y) ||
            a.id - b.id,
        )[0];
      if (farthest) {
        const distance =
          Math.sqrt(sq(farthest.x - g.cell.x) + sq(farthest.y - g.cell.y)) * CELL_UNITS;
        this.hurt(
          farthest,
          ((raw * link.values.damage_per) / 100) * (1 + Math.floor(distance / 400) * 0.1),
          'pure',
          g.id,
        );
      }
    }
    // Carry fractional tick debt so fast towers keep their average rate at 30 Hz.
    g.cooldown += Math.max(1, this.attackInterval(g) * TICK_HZ);
    for (const c of splitTargets)
      this.hurt(
        c,
        ((num(u, 'AttackDamageMin') + num(u, 'AttackDamageMax')) / 2) * (1 + bonus / 100),
        'physical',
        g.id,
        'split',
      );
    for (const a of this.gemAbilities(g))
      if (a.kind === 'splash') {
        if (!landed) continue;
        for (const c of [...this.creeps])
          if (sq(c.x - target.x) + sq(c.y - target.y) <= sq(a.radius))
            this.hurt(c, raw * a.amount, 'pure', g.id, 'splash');
      }
    for (const a of this.gemAbilities(g)) {
      if (!landed) break;
      if (a.kind === 'script' && this.roll(a.chance, g, a.name))
        this.scriptEffect(g, target, raw, a.fn, a.args, tick);
      if (a.kind === 'hit-effect' && this.roll(a.chance, g, a.name)) {
        if (a.self) {
          if (a.states.includes('MODIFIER_STATE_DISARMED') && !protectedTower)
            g.disabledUntil = tick + Math.round(a.duration * TICK_HZ);
        } else
          for (const c of this.creeps)
            if (c === target || (a.radius > 0 && this.near(target, c, a.radius)))
              this.applyEffect(c, g, a, tick);
      }
    }
    if (landed && this.creeps.includes(target))
      for (const effect of this.gemAbilities(g)) {
        if (effect.kind !== 'slow' && effect.kind !== 'armor' && effect.kind !== 'poison') continue;
        if (this.immune(target) && effect.kind !== 'armor') continue;
        target.modifiers ??= {};
        const key =
          effect.kind === 'poison' ? `${effect.modifier}:${g.id}:${tick}` : effect.modifier;
        target.modifiers[key] = {
          expires: tick + Math.round(effect.duration * TICK_HZ),
          slow: effect.kind === 'slow' ? effect.amount : 0,
          armor: effect.kind === 'armor' ? effect.amount : 0,
          ...(effect.kind === 'poison'
            ? {
                poison: {
                  damage: effect.amount,
                  next: tick + Math.round(effect.interval * TICK_HZ),
                  interval: Math.round(effect.interval * TICK_HZ),
                  source: g.id,
                },
              }
            : {}),
        };
      }
  }

  private hurt(
    c: Creep,
    raw: number,
    type: 'physical' | 'magical' | 'pure',
    source: number,
    via: HitVia = 'effect',
  ): boolean {
    const attack = via === 'attack';
    if (!this.creeps.includes(c)) return false;
    const attacker = this.gems.find((g) => g.id === source);
    const skills = this.enemySkills(c);
    if (attack) this.runStats.attacks++;
    if (
      attack &&
      skills.includes('guai_shanbi') &&
      !(attacker && this.towerState(attacker, 'MODIFIER_STATE_CANNOT_MISS')) &&
      this.roll(50, c, 'evasion', true)
    ) {
      this.runStats.dodged++;
      return false;
    }
    if (type === 'magical' && this.immune(c)) return true;
    if (c.shield && c.shield.charges > 0 && c.shield.expires > this.time) {
      c.shield.charges--;
      return true;
    }
    const stats = this.creepStats(c);
    const armor = stats.armor;
    const factor =
      type === 'physical'
        ? 1 - (0.06 * armor) / (1 + 0.06 * Math.abs(armor))
        : type === 'magical'
          ? 1 - stats.magicResist / 100
          : 1;
    const incoming = Object.values(c.modifiers ?? {}).reduce(
      (sum, m) => sum + (m.properties?.MODIFIER_PROPERTY_INCOMING_DAMAGE_PERCENTAGE ?? 0),
      0,
    );
    let damage = Math.max(0, raw * factor * (1 + incoming / 100));
    if (type === 'physical' && skills.includes('enemy_wumian')) damage *= 0.25;
    if (type === 'physical' && c.modifiers?.modifier_medusa_stone_gaze_stone) damage *= 2;
    if (type === 'physical' && skills.includes('mars_bulwark') && attacker) {
      const route = c.fly ? this.flyRoute : this.route,
        next = route[Math.min(c.step, route.length - 1)];
      const dx = next.x - c.x,
        dy = next.y - c.y,
        ax = attacker.cell.x - c.x,
        ay = attacker.cell.y - c.y;
      const length = Math.sqrt((dx * dx + dy * dy) * (ax * ax + ay * ay));
      const facing = length ? (dx * ax + dy * ay) / length : -1;
      if (facing >= 0.7071067811865476) damage *= 0.3;
      else if (facing >= 0) damage *= 0.7;
    }
    // DamageFilter (line 13041): MVP +10%/level and +100% per nearby MVP-max ally, capped at 500%, on every damage type.
    if (attacker) {
      const bonus = Math.min(
        500,
        Math.min(MVP_CAP, (attacker.level ?? 0) * MVP_STEP) + 100 * this.mvpAuras(attacker),
      );
      if (bonus) damage = Math.floor((damage * (100 + bonus)) / 100);
    }
    c.hp -= damage;
    this.events.push({ type: 'attack', from: source, to: c.id, damage, x: c.x, y: c.y, via });
    this.waveDamage[source] = (this.waveDamage[source] ?? 0) + damage;
    if (attacker) {
      const lifetime = (this.runStats.damageByTower[source] ??= { name: attacker.name, damage: 0 });
      lifetime.name = attacker.name;
      lifetime.damage += damage;
      lifetime[type] = (lifetime[type] ?? 0) + damage;
      if (damage > (this.runStats.biggestHit?.damage ?? 0))
        this.runStats.biggestHit = { damage, name: attacker.name, level: this.level };
    }
    if (skills.includes('tidehunter_blubber')) {
      if (!c.cleanse || this.time - c.cleanse.last > 10 * TICK_HZ)
        c.cleanse = { damage: 0, last: this.time };
      c.cleanse.damage += damage;
      c.cleanse.last = this.time;
      if (c.cleanse.damage >= 80000) {
        delete c.modifiers;
        c.cleanse.damage = 0;
      }
    }
    if (c.hp <= 0) this.kill(c, source);
    return true;
  }

  /** OnEntityKilled (line 6380): kill score, win streak, then XP and gold by level band. */
  private kill(c: Creep, source?: number) {
    const s = this.runStats;
    s.kills++;
    const byTower = source === undefined ? undefined : s.damageByTower[source];
    if (byTower) byTower.kills = (byTower.kills ?? 0) + 1;
    bump(s.killsByUnit, c.name);
    const bossLike = c.name.includes('boss') || c.name.includes('tester');
    // shortcut: the boss score also needs _G.is_boss_entered false, i.e. the boss had not reached the castle; one boss per wave makes that always true here.
    if (bossLike) {
      s.killScore += 10 + (EXTRA_KILL[c.name] ?? 0);
      s.extraKills += EXTRA_KILL[c.name] ?? 0;
    }
    if (c.elite) {
      s.killScore += 2;
      s.extraKills += 1;
    }
    if (!c.name.includes('boss') && !c.elite) s.killScore += 1;
    this.addStreak(c.name.includes('boss') ? 10 : c.elite ? 1.5 : 0.75);
    const l = this.level;
    let reward =
      l % 10 === 0 && l <= 50 ? 300 : l > 10 && l < 50 ? 5 * (Math.floor(l / 10) + 1) : 5;
    if (c.elite) reward *= 10;
    this.xp += reward;
    if (reward >= 100) reward /= 2;
    const killer = this.gems.find((g) => g.id === source);
    if (killer) {
      const fields = this.allyFields(killer);
      if (fields.some((a) => a.modifier === 'modifier_tower_tanlan') && this.rng.int(1, 100) <= 5)
        reward *= 10;
      if (
        fields.some((a) => a.modifier === 'modifier_tower_huichun_aura') &&
        this.rng.int(1, 100) <= 3
      )
        this.castleHp = Math.min(
          this.luaValue<number>('gem_castle_hp_max'),
          this.castleHp + c.damage,
        );
    }
    this.gold += Math.floor(reward);
    s.goldEarned += Math.floor(reward);
    this.creeps = this.creeps.filter((x) => x !== c);
    this.events.push({ type: 'kill', id: c.id, gold: Math.floor(reward) });
  }

  step(tick: number) {
    this.time = tick;
    this.events = [];
    if (this.phase === 'lost' || this.phase === 'won') return;
    this.runStats.ticks = tick + 1;
    if (tick % SPAWN_TICKS === 0) this.adjustStreak();
    this.heroStep(tick);
    this.stoneLineStep(tick);
    if (this.tabletUpgradeIn > 0 && --this.tabletUpgradeIn === 0) {
      for (const g of [...this.gems]) {
        const upgrade = this.combineOptions(g.id).find((p) => p.kind === 'tablet-upgrade');
        if (upgrade) this.applyProgression(upgrade, g.id);
      }
    }
    if (this.phase !== 'wave') return;
    this.waveTicks++;
    if (this.toSpawn > 0 && tick >= this.nextSpawn) {
      this.spawn();
      this.nextSpawn = tick + SPAWN_TICKS;
    }
    this.tabletStep(tick);
    this.refreshFields(tick);
    this.delayedEffects(tick);
    for (const c of [...this.creeps]) {
      for (const [name, m] of Object.entries(c.modifiers ?? {})) {
        if (m.poison && m.poison.next <= tick && m.poison.next <= m.expires) {
          this.hurt(c, m.poison.damage, 'magical', m.poison.source, 'dot');
          m.poison.next += m.poison.interval;
        }
        if (m.expires <= tick) delete c.modifiers![name];
      }
      if (c.modifiers && !Object.keys(c.modifiers).length) delete c.modifiers;
      if (this.creeps.includes(c)) {
        if (this.enemySkills(c).includes('enemy_recharge') && !this.creepStats(c).noHeal)
          c.hp = Math.min(c.maxHp, c.hp + (c.maxHp * 0.003) / TICK_HZ);
        if (tick % 3 === 0) this.enemyThink(c, tick);
        this.move(c);
      }
    }
    const distances = new Map<Creep, number>();
    for (const g of this.gems) this.attack(g, tick, distances);
    if (tick % SPAWN_TICKS === 0) {
      const castle = this.flyRoute[this.flyRoute.length - 1];
      for (const c of [...this.creeps]) {
        if (sq(c.x - castle.x) + sq(c.y - castle.y) > sq(CASTLE_RADIUS)) continue;
        let damage = this.castleDamage(c);
        const evasion = this.castleBuffs.evasion,
          guard = this.castleBuffs.guard;
        if (evasion?.expires > tick && this.rng.int(0, 100) < evasion.amount) damage = 0;
        if (guard?.expires > tick) damage = Math.max(0, damage - guard.amount);
        this.castleHp -= damage;
        this.runStats.leaks++;
        this.runStats.castleDamageTaken += damage;
        // Line 3801: only damage that lands costs win streak.
        if (damage > 0) this.addStreak(-damage * 3);
        this.creeps = this.creeps.filter((x) => x !== c);
        this.events.push({ type: 'leak', id: c.id, damage });
        if (this.castleHp <= 0) break;
      }
    }
    if (this.castleHp <= 0) {
      this.castleHp = 0;
      // Lines 3835 and 7493: falling after wave 50 is a win.
      this.end(this.level > LAST_LEVEL ? 'won' : 'lost');
    } else if (this.toSpawn <= 0 && this.creeps.length === 0) {
      const mvp =
        this.level > LAST_LEVEL
          ? undefined
          : this.gems
              .filter((g) => (g.level ?? 0) < 10)
              .sort(
                (a, b) =>
                  (this.waveDamage[b.id] ?? 0) - (this.waveDamage[a.id] ?? 0) || a.id - b.id,
              )[0];
      if (mvp && (this.waveDamage[mvp.id] ?? 0) > 0) {
        mvp.level = (mvp.level ?? 0) + 1;
        // level_up (line 6857) counts the MVP-max towers after each award (quest q304).
        this.runStats.mvpAwards++;
        this.runStats.mvpMaxTowers = Math.max(
          this.runStats.mvpMaxTowers,
          this.gems.filter((g) => g.level === 10).length,
        );
      }
      this.recordWave();
      this.runStats.wavesCleared++;
      if (this.level === LAST_LEVEL && !this.config.endless) {
        this.end('won');
        return;
      }
      // EndRoundIfNoEnemyAlive (line 13441)
      for (const g of this.gems) [g.cooldown, g.target] = [0, null];
      this.beacon = null; // start_build removes the beacon (line 4662)
      this.route = this.findRoute() ?? this.route;
      if (this.level >= LAST_LEVEL) {
        // No build phase after 50 (line 4683): the next wave follows after 11 s at 50, else 1.1 s.
        const delay = Math.round((this.level === LAST_LEVEL ? 11 : 1.1) * TICK_HZ);
        this.level++;
        // start_shuaguai (line 6334): reaching level 101 ends the run as a win.
        if (this.level > 2 * LAST_LEVEL) this.end('won');
        else {
          this.startWave();
          this.nextSpawn = tick + delay;
          this.waveTicks = -delay; // the original starts the rage stopwatch when spawning begins
        }
      } else {
        this.level++;
        this.phase = 'build';
      }
    }
  }

  /** The wave's row in the run stats: this wave's share of the running totals. */
  private recordWave() {
    const s = this.runStats,
      sum = (k: 'gold' | 'kills' | 'leaks' | 'castle') => s.waves.reduce((n, w) => n + w[k], 0);
    s.waves.push({
      level: this.level,
      creep: this.spawnName,
      damage: Object.values(this.waveDamage).reduce((n, d) => n + d, 0),
      gold: s.goldEarned - sum('gold'),
      kills: s.kills - sum('kills'),
      leaks: s.leaks - sum('leaks'),
      castle: s.castleDamageTaken - sum('castle'),
      ticks: this.waveTicks,
    });
  }

  private end(result: 'won' | 'lost') {
    if (this.phase === 'wave' && this.runStats.waves.at(-1)?.level !== this.level)
      this.recordWave();
    this.phase = result;
    this.runStats.result = result;
    this.runStats.castleHpEnd = this.castleHp;
  }

  /** Run statistics so far (read-only; the sim keeps collecting into it). */
  get stats(): Readonly<RunStats> {
    return this.runStats;
  }

  /** Everything that defines the game, for the determinism hash. */
  snapshot() {
    const { phase, level, castleHp, gold, xp, gems, draft, creeps, toSpawn, nextSpawn, nextId } =
      this;
    return {
      phase,
      level,
      castleHp,
      gold,
      xp,
      gems,
      stones: [...this.stones.keys()].sort((a, b) => a - b),
      draft,
      creeps,
      toSpawn,
      nextSpawn,
      nextId,
      tabletUpgradeIn: this.tabletUpgradeIn,
      tabletReady: this.tabletReady,
      tabletCasts: this.tabletCasts,
      tabletFields: this.tabletFields,
      time: this.time,
      waveTicks: this.waveTicks,
      waveDamage: this.waveDamage,
      delayed: this.delayed,
      hero: this.hero,
      heroPosition: this.heroPosition,
      heroRoute: this.heroRoute,
      heroFacing: this.heroFacing,
      beacon: this.beacon,
      stoneLine: this.stoneLine,
      pendingHero: this.pendingHero,
      prayers: this.prayers,
      perfected: this.perfected,
      swapTarget: this.swapTarget,
      castleBuffs: this.castleBuffs,
      config: this.config,
      winStreak: this.winStreak,
      waveEnemyCount: this.waveEnemyCount,
      waveNames: this.waveNames,
      stats: this.runStats,
    };
  }
}

const key = (c: Cell) => c.y * 64 + c.x;
const copyRoute = (r: Cell[] | null) => r && r.map((c) => ({ x: c.x, y: c.y }));
const sq = (v: number) => v * v;

const PROPERTY_LABELS: Record<string, [string, string]> = {
  MODIFIER_PROPERTY_ATTACKSPEED_BONUS_CONSTANT: ['', ' attack speed'],
  MODIFIER_PROPERTY_DAMAGEOUTGOING_PERCENTAGE: ['', '% damage'],
  MODIFIER_PROPERTY_ATTACK_RANGE_BONUS: ['', ' attack range'],
  MODIFIER_PROPERTY_MOVESPEED_BONUS_CONSTANT: ['', ' move speed'],
  MODIFIER_PROPERTY_MOVESPEED_BONUS_PERCENTAGE: ['', '% move speed'],
  MODIFIER_PROPERTY_PHYSICAL_ARMOR_BONUS: ['', ' armor'],
  MODIFIER_PROPERTY_MAGICAL_RESISTANCE_BONUS: ['', '% magic resistance'],
  MODIFIER_PROPERTY_MAGICAL_RESISTANCE_DECREPIFY_UNIQUE: ['', '% magic resistance'],
  MODIFIER_PROPERTY_INCOMING_DAMAGE_PERCENTAGE: ['', '% damage taken'],
};
/** VPK modifier properties as plain effect lines, e.g. "+30 attack speed". */
function propertyLines(properties: Record<string, number>) {
  return Object.entries(properties).flatMap(([k, v]) => {
    if (k === 'MODIFIER_PROPERTY_DISABLE_HEALING') return v ? ['Cannot regenerate'] : [];
    const label = PROPERTY_LABELS[k];
    if (!label || !v) return [];
    return [`${v > 0 ? '+' : ''}${v}${label[1]}`];
  });
}
/** A VPK modifier state in plain words. */
function stateLine(state: string) {
  const words: Record<string, string> = {
    MODIFIER_STATE_STUNNED: 'Stunned',
    MODIFIER_STATE_ROOTED: 'Rooted',
    MODIFIER_STATE_MAGIC_IMMUNE: 'Magic immune',
    MODIFIER_STATE_DISARMED: 'Disarmed',
    MODIFIER_STATE_SILENCED: 'Silenced',
  };
  return words[state] ?? state.replace('MODIFIER_STATE_', '').toLowerCase().replaceAll('_', ' ');
}
