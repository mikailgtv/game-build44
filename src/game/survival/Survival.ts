import { clamp } from "../core/math";
import { DIFFICULTY, type Difficulty } from "../enemies/EnemyConfig";

/** Milestones announced once, persisted so they never repeat after loading. */
export const MILESTONES = [
  { id: "firstNight", label: "First Night Survived" },
  { id: "firstWall", label: "First Wall Defended" },
  { id: "firstCommander", label: "First Commander Slain" },
  { id: "firstBoss", label: "The Overlord Falls" },
  { id: "sevenNights", label: "Seven Nights Survived" },
  { id: "castleMax", label: "Castle Fully Built" },
] as const;
export type MilestoneId = (typeof MILESTONES)[number]["id"];

export type MoraleEvent = "breach" | "commanderSlain" | "bossSlain" | "bossArrives" | "invasionWon";

export interface SurvivalStats {
  demons: number;
  coins: number;
  buildings: number;
  bosses: number;
}

export interface SurvivalSave {
  castleFrac: number;
  civilian: number;
  soldier: number;
  difficulty: Difficulty;
  shake: boolean;
  stats: SurvivalStats;
  milestones: string[];
  /** Nights (day numbers) whose boss reward has already been paid. */
  bossRewards: number[];
}

export interface SurvivalView {
  castleHp: number;
  castleMax: number;
  civilian: number;
  soldier: number;
  difficulty: Difficulty;
  shake: boolean;
  defeated: boolean;
  summaryReady: boolean;
  stats: SurvivalStats & { nights: number; commanders: number };
  milestones: string[];
  cores: number;
}

const MORALE_EVENTS: Record<MoraleEvent, [civilian: number, soldier: number]> = {
  breach: [-9, -8],
  commanderSlain: [8, 12],
  bossSlain: [22, 26],
  bossArrives: [-14, -10],
  invasionWon: [12, 10],
};

const isDifficulty = (v: unknown): v is Difficulty => v === "story" || v === "kingdom" || v === "infernal";
const num = (v: unknown, fallback: number, lo: number, hi: number) =>
  typeof v === "number" && Number.isFinite(v) ? clamp(v, lo, hi) : fallback;

/**
 * Kingdom survival layer: castle integrity, civilian and soldier morale, difficulty,
 * lifetime statistics, milestones and boss-reward bookkeeping. Pure state — the Game
 * class decides when events happen and what to show.
 */
export class Survival {
  castleHp = 1;
  castleMax = 1;
  civilian = 70;
  soldier = 70;
  difficulty: Difficulty = "kingdom";
  shake = true;
  defeated = false;
  stats: SurvivalStats = { demons: 0, coins: 0, buildings: 0, bosses: 0 };
  readonly milestones = new Set<string>();
  readonly bossRewards: number[] = [];

  /** Castle health scales with the castle's level; the current fraction is preserved on upgrade. */
  static maxFor(level: number) {
    return 180 + Math.max(1, level) * 70;
  }

  setLevel(level: number) {
    const next = Survival.maxFor(level);
    if (this.castleMax <= 1) {
      this.castleMax = next;
      this.castleHp = next;
      return;
    }
    if (next === this.castleMax) return;
    const frac = this.castleHp / this.castleMax;
    this.castleMax = next;
    this.castleHp = Math.max(1, Math.round(next * Math.max(frac, 0.2)));
  }

  /** @returns true when this hit destroyed the castle. */
  hitCastle(amount: number): boolean {
    if (this.defeated) return false;
    const dealt = Math.max(1, Math.round(amount * DIFFICULTY[this.difficulty].damage));
    this.castleHp = Math.max(0, this.castleHp - dealt);
    this.civilian = clamp(this.civilian - 0.8, 0, 100);
    this.soldier = clamp(this.soldier - 0.4, 0, 100);
    if (this.castleHp <= 0) this.defeated = true;
    return this.defeated;
  }

  heal(amount: number) {
    if (this.defeated) return;
    this.castleHp = Math.min(this.castleMax, this.castleHp + amount);
  }

  morale(event: MoraleEvent) {
    const [c, s] = MORALE_EVENTS[event];
    this.civilian = clamp(this.civilian + c, 0, 100);
    this.soldier = clamp(this.soldier + s, 0, 100);
  }

  /** A knight kill rallies the defenders a little. */
  rally(amount = 0.7) {
    this.soldier = clamp(this.soldier + amount, 0, 100);
  }

  /**
   * Slow morale drift. Invasions and hunger wear people down; calm and food restore them.
   * Recovery speed follows the difficulty setting.
   */
  update(dt: number, invasion: boolean, food: number) {
    if (this.defeated) return;
    const recovery = DIFFICULTY[this.difficulty].recovery;
    if (invasion) {
      this.civilian = clamp(this.civilian - dt * 0.05, 0, 100);
    } else {
      const target = food > 0 ? 80 : 45;
      this.civilian = this.towards(this.civilian, target, dt * 0.45 * recovery);
      this.soldier = this.towards(this.soldier, 75, dt * 0.35 * recovery);
      // Workers patch the keep when no demon is near; happier people work faster.
      this.heal(dt * 1.4 * recovery * (0.7 + this.civilian / 100 * 0.6));
    }
  }

  private towards(v: number, target: number, step: number) {
    return v < target ? Math.min(target, v + step) : Math.max(target, v - step);
  }

  /** Defender strength: 0.85 at rock-bottom morale up to 1.15 when inspired. */
  get soldierFactor() {
    return 0.85 + this.soldier / 100 * 0.3;
  }

  /** Very low soldier morale makes guards hesitate on some swings (never random chaos). */
  get hesitates() {
    return this.soldier < 25 && Math.random() < 0.3;
  }

  /** Dawn bonus multiplier: content people produce a little more. */
  get civilianFactor() {
    return 0.9 + this.civilian / 100 * 0.2;
  }

  dawnRepair() {
    const share = 0.3 * DIFFICULTY[this.difficulty].recovery;
    this.heal(Math.round(this.castleMax * share));
  }

  /** @returns true when the reward for this night had not been paid yet. */
  claimBossReward(day: number): boolean {
    if (this.bossRewards.includes(day)) return false;
    this.bossRewards.push(day);
    this.stats.bosses++;
    return true;
  }

  /** @returns the labels of milestones newly reached (each is announced exactly once). */
  unlock(id: MilestoneId): string | null {
    if (this.milestones.has(id)) return null;
    this.milestones.add(id);
    return MILESTONES.find(m => m.id === id)!.label;
  }

  snapshot(): SurvivalSave {
    return {
      castleFrac: Math.round(this.castleHp / this.castleMax * 1000) / 1000,
      civilian: Math.round(this.civilian),
      soldier: Math.round(this.soldier),
      difficulty: this.difficulty,
      shake: this.shake,
      stats: { ...this.stats },
      milestones: [...this.milestones],
      bossRewards: [...this.bossRewards],
    };
  }

  /** Accepts any (or no) saved data: pre-0.3 saves simply start with defaults. */
  restore(saved: Partial<SurvivalSave> | undefined, level: number) {
    this.defeated = false;
    this.castleMax = Survival.maxFor(level);
    // Never resume with a destroyed keep: a defeated save restarts that night at 25 %.
    const frac = num(saved?.castleFrac, 1, 0, 1);
    this.castleHp = Math.max(1, Math.round(this.castleMax * Math.max(frac, 0.25)));
    this.civilian = num(saved?.civilian, 70, 0, 100);
    this.soldier = num(saved?.soldier, 70, 0, 100);
    if (isDifficulty(saved?.difficulty)) this.difficulty = saved!.difficulty;
    if (typeof saved?.shake === "boolean") this.shake = saved.shake;
    const st = saved?.stats;
    const count = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
    this.stats = { demons: count(st?.demons), coins: count(st?.coins), buildings: count(st?.buildings), bosses: count(st?.bosses) };
    this.milestones.clear();
    for (const id of Array.isArray(saved?.milestones) ? saved!.milestones : []) {
      if (MILESTONES.some(m => m.id === id)) this.milestones.add(id);
    }
    this.bossRewards.length = 0;
    for (const d of Array.isArray(saved?.bossRewards) ? saved!.bossRewards : []) {
      if (Number.isInteger(d) && d > 0 && !this.bossRewards.includes(d)) this.bossRewards.push(d);
    }
  }
}
