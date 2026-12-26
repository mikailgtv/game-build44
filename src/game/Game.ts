import { AudioManager } from "./audio/AudioManager";
import { WildlifeAudio } from "./audio/WildlifeAudio";
import { BUILD_SITES, BUILDINGS, type BuildingKind } from "./buildings/BuildingConfig";
import { BuildingManager } from "./buildings/BuildingManager";
import { Camera } from "./camera/Camera";
import { KNIGHT } from "./character/CharacterController";
import { Knight } from "./character/Knight";
import type { Action, Strike } from "./combat/CombatConfig";
import { WORLD } from "./config";
import { clamp } from "./core/math";
import { context, createSurface, type Surface } from "./core/surface";
import { DefenseSystem } from "./defense/DefenseSystem";
import { ECONOMY } from "./economy/EconomyConfig";
import { ResourceStore } from "./economy/Resources";
import { EnemyManager, type RaidStatus } from "./enemies/EnemyManager";
import { InputController } from "./input/InputController";
import { DynamicLighting } from "./lighting/DynamicLighting";
import { backupSave, loadSave, resetSave, writeSave } from "./platform/storage";
import { CastleProgression, TIERS } from "./progression/CastleProgression";
import { Survival, type MilestoneId, type SurvivalView } from "./survival/Survival";
import { DIFFICULTY, SIEGE_LABEL, type Difficulty } from "./enemies/EnemyConfig";
import type { GearKey } from "./progression/PlayerProgression";
import { groundLine, Renderer, type Scene } from "./render/Renderer";
import { MARKER_SECONDS, type Marker } from "./render/marker";
import { DayNightCycle } from "./time/DayNightCycle";
import { STAGES, TIME, type StageId } from "./time/TimeConfig";
import { ROLES, type VillagerRole } from "./villagers/VillagerConfig";
import { VillagerManager } from "./villagers/VillagerManager";

export type Panel = "time" | "upgrade" | "site" | "help" | "camera";
export type KingdomTab = "castle" | "people" | "knight";

export interface PinAnchor {
  x: number;
  y: number;
  label: string;
  kind: "castle" | "site";
  siteId?: string;
  ready: boolean;
}

export interface GameState {
  canZoomIn: boolean;
  canZoomOut: boolean;
  /** In-game hour, rounded down to the minute. */
  hour: number;
  day: number;
  stage: StageId;
  paused: boolean;
  speed: number;
  follow: boolean;
  muted: boolean;
  volume: number;
  level: number;
  coins: number;
  wood: number;
  stone: number;
  food: number;
  caps: { wood: number; stone: number; food: number };
  pop: number;
  maxPop: number;
  roles: Record<VillagerRole, number>;
  hp: number;
  maxHp: number;
  dead: boolean;
  gear: { sword: number; shield: number; armor: number; mastery: number };
  workshopLevel: number;
  raid: RaidStatus;
  survival: SurvivalView;
  /** Main menu overlay is showing (the simulation is paused behind it). */
  menu: boolean;
  /** A saved kingdom exists, so the menu can offer Continue. */
  hasSave: boolean;
  near: boolean;
  building: boolean;
  action: Action | null;
  cooldown: number;
  maxCooldown: number;
  stamina: number;
  maxStamina: number;
  combo: number;
  exhausted: boolean;
  panel: Panel | null;
  tab: KingdomTab;
  selectedSiteId: string | null;
  notice: string | null;
  /** Incremented on building/HP changes so site panels reflect fresh data without 60Hz churn. */
  revision: number;
}

export const INITIAL_STATE: GameState = {
  canZoomIn: true, canZoomOut: true, hour: TIME.startHour, day: 1, stage: "morning",
  paused: false, speed: 1, follow: true, muted: false, volume: 0.6,
  level: 1, coins: 0, wood: ECONOMY.initial.wood, stone: ECONOMY.initial.stone, food: ECONOMY.initial.food,
  caps: { ...ECONOMY.baseCap },
  pop: 2, maxPop: ECONOMY.basePop,
  roles: { worker: 2, lumberjack: 0, farmer: 0, archer: 0, guard: 0 },
  hp: 100, maxHp: 100, dead: false,
  gear: { sword: 0, shield: 0, armor: 0, mastery: 0 },
  workshopLevel: 0,
  raid: { phase: "calm", night: 1, stage: null, siegeType: null, riftsOpen: 0, activeRifts: 0, remaining: 0, total: 0, defeated: 0, warnings: [], boss: null },
  survival: {
    castleHp: 250, castleMax: 250, civilian: 70, soldier: 70, difficulty: "kingdom", shake: true,
    defeated: false, summaryReady: false, milestones: [], cores: 0,
    stats: { demons: 0, coins: 0, buildings: 0, bosses: 0, nights: 0, commanders: 0 },
  },
  menu: true, hasSave: false,
  near: true, building: false, action: null, cooldown: 0, maxCooldown: 6,
  stamina: 100, maxStamina: 100, combo: 0, exhausted: false,
  panel: null, tab: "castle", selectedSiteId: null, notice: null, revision: 0,
};

/** Rows above the turf that still count as "the ground" — generous enough for fingertips. */
const TAP_REACH = 46;
/** World px the camera leads ahead of a moving knight. */
const LOOK_AHEAD = 26;

/** Owns the loop and wires systems together. UI talks to the game only through this class. */
export class Game {
  readonly cycle = new DayNightCycle();
  readonly knight = new Knight();
  readonly audio = new AudioManager();
  readonly wildlife = new WildlifeAudio();
  readonly camera = new Camera();
  readonly kingdom = new CastleProgression();
  readonly resources = new ResourceStore(this.kingdom);
  readonly buildings = new BuildingManager();
  readonly villagers = new VillagerManager();
  readonly enemies = new EnemyManager();
  readonly defense = new DefenseSystem();
  readonly survival = new Survival();
  private light = new DynamicLighting();
  private renderer = new Renderer();
  private input: InputController;
  private view: Surface = createSurface(1, 1);
  private observer: ResizeObserver;
  private marker: Marker | null = null;
  private follow = true;
  private scene: Scene;
  private frame = 0;
  private last = 0;
  private disposed = false;
  private panel: Panel | null = null;
  private tab: KingdomTab = "castle";
  private selectedSiteId: string | null = null;
  private notice: string | null = null;
  private noticeTimer = 0;
  private revision = 0;
  private shown: GameState = INITIAL_STATE;
  private clockRefresh = 0;
  private lastPinKey = "";
  private dpr = 1;
  private ready = false;
  private menuOpen = true;
  private hasSaved = false;
  private defeatAge = 0;
  private summaryReady = false;
  private hitStop = 0;
  private autosave = 0;
  private notices: string[] = [];
  private lastCastleBand = 4;
  private unlock = () => this.audio.unlock();
  private followPoint = () => this.knight.x + (this.knight.controller.moving ? this.knight.controller.facing * LOOK_AHEAD : 0);

  constructor(
    private canvas: HTMLCanvasElement,
    private onState: (s: GameState) => void,
    private onPin?: (pin: PinAnchor | null) => void,
  ) {
    this.scene = {
      camX: this.camera.x, t: 0, hour: this.cycle.hour,
      light: this.light, knight: this.knight, kingdom: this.kingdom, marker: null,
      buildings: this.buildings, villagers: this.villagers, enemies: this.enemies, defense: this.defense,
      rifts: this.enemies.rifts, selectedSiteId: null, birdScatter: 1, shake: 0,
    };
    this.input = new InputController(canvas, this.camera, {
      onChange: () => this.changed(),
      onTap: (x, y, double) => this.tap(x, y, double),
      onManualCamera: () => this.camera.release(),
      onGuard: (held) => this.guard(held),
      onCommand: (c) => {
        if (c === "follow") this.toggleFollow();
        else if (c === "knight") this.returnToKnight();
        else if (c === "mute") this.setMuted(!this.audio.muted && this.audio.volume > 0);
        else if (c === "pause") this.togglePause();
        else if (c === "attack" || c === "royal") this.strike(c);
        else if (c === "heavy") this.strike("heavy");
        else if (c === "dodge") this.knight.dodge();
        else if (c === "upgrade" || c === "help") this.togglePanel(c);
        else if (c === "build") this.inspectNearestSite();
        else if (c === "confirm") {
          if (this.panel === "upgrade" && this.tab === "castle") {
            if (this.shown.near) this.upgrade();
            else this.runToGate();
          }
        }
        else if (c === "close") this.closePanel();
        else this.home();
      },
    });
    this.wireCallbacks();
    this.wireSurvival();
    window.addEventListener("pointerdown", this.unlock, true);
    window.addEventListener("pointerup", this.unlock, true);
    window.addEventListener("keydown", this.unlock, true);
    this.observer = new ResizeObserver(() => this.resize());
    this.observer.observe(canvas);
    // Only the final viewport and composited scene are opaque. Sprite surfaces retain their alpha.
    this.canvas.getContext("2d", { alpha: false });
    this.view.getContext("2d", { alpha: false });
    this.light.update(this.cycle);
    this.syncCaps();
    this.survival.setLevel(this.kingdom.level);
    // `#test` (automation) and "Reload latest save" skip the title screen.
    let skipMenu = location.hash === "#test";
    try {
      if (sessionStorage.getItem("emberwatch:skipMenu")) skipMenu = true;
      sessionStorage.removeItem("emberwatch:skipMenu");
    } catch { /* storage blocked */ }
    this.menuOpen = !skipMenu;
    this.resize();
    void loadSave().then((save) => {
      if (this.disposed) return;
      this.hasSaved = !!save;
      if (save) this.applySave(save);
      this.ready = true;
      this.emit();
    });
    this.frame = requestAnimationFrame(this.loop);
  }

  private wireCallbacks() {
    this.knight.onFootstep = (running) => this.audio.footstep(running, (this.knight.x - this.camera.x) / (this.camera.worldWidth / 2));
    this.knight.combat.onSound = (cue) => this.audio.play(cue);
    this.knight.combat.onCombatNoise = () => this.wildlife.triggerCombatDisturbance();
    this.enemies.rifts.onSound = (cue) => this.audio.play(cue);
    this.buildings.onSound = (cue) => {
      this.audio.play(cue);
      this.revision++;
    };
    this.villagers.onSound = (cue) => this.audio.play(cue);
    this.villagers.onArrow = (shot) => this.defense.fire(shot);
    this.villagers.onDeposit = (x, kind, amount) => {
      const label = kind === "wood" ? `+${amount}W` : kind === "stone" ? `+${amount}S` : `+${amount}F`;
      const colour = kind === "wood" ? "#d9a662" : kind === "stone" ? "#d2dce6" : "#f2d665";
      this.enemies.addPopup(x, 30, label, colour);
      this.changed();
    };
    this.villagers.onGuardStrike = (guard, enemy, damage) => {
      // Soldier morale: inspired guards hit harder; broken ones occasionally hesitate.
      if (this.survival.hesitates) return;
      this.enemies.damageEnemy(enemy, Math.round(damage * this.survival.soldierFactor), guard.facing, false, 70);
      this.wildlife.triggerCombatDisturbance();
    };
    this.enemies.onSound = (cue) => this.audio.play(cue);
    this.enemies.onBounty = (_x, coins) => {
      this.resources.addCoins(coins);
      this.survival.stats.coins += coins;
      this.changed();
    };
    this.enemies.onKnightHit = (enemy, rawDamage) => {
      const facingEnemy = (enemy.x >= this.knight.x ? 1 : -1) === this.knight.controller.facing;
      const guarded = this.knight.guarding && facingEnemy;
      const result = this.knight.stats.takeDamage(rawDamage, guarded);
      if (result.blocked) {
        this.audio.play("guardHit");
        this.enemies.addPopup(this.knight.x, 38, "BLOCK", "#86e8ff");
        this.enemies.burstSparks(this.knight.x + this.knight.controller.facing * 8, 22, -this.knight.controller.facing, "#fff4a8", 7);
        enemy.vx = -enemy.facing * 120;
      } else if (result.lost > 0) {
        this.audio.play("knightHit");
        this.enemies.addPopup(this.knight.x, 38, `-${result.lost}`, "#ff6666");
        this.enemies.burstSparks(this.knight.x, 22, enemy.facing, "#ff7659", 6);
        if (result.killed) this.showNotice("Knight fallen! Respawning at castle...");
      }
      this.emit();
    };
    this.enemies.onDawn = (day, survivedRaid) => {
      const farms = this.buildings.operational("farm");
      let farmCoins = 0;
      let farmFood = 0;
      for (const f of farms) {
        farmCoins += ECONOMY.yields.farmDawnCoins[f.level - 1];
        farmFood += ECONOMY.yields.farmFood[f.level - 1];
      }
      const waveBonus = survivedRaid ? ECONOMY.dawnBaseCoins + Math.min(day, 6) * ECONOMY.dawnWaveCoins : Math.round(ECONOMY.dawnBaseCoins * 0.5);
      // Content civilians work a little harder; an anxious kingdom produces a little less.
      const totalCoins = Math.round((waveBonus + farmCoins) * this.survival.civilianFactor);
      this.resources.addCoins(totalCoins);
      this.survival.stats.coins += totalCoins;
      this.survival.dawnRepair();
      this.checkMilestones();
      const addedFood = farmFood > 0 ? this.resources.deposit("food", farmFood) : 0;
      this.audio.play("dawnReward");
      this.showNotice(
        survivedRaid
          ? `Victory! +${totalCoins} Coins${addedFood ? `, +${addedFood} Food` : ""}`
          : `Dawn of Day ${day}: +${totalCoins} Coins${addedFood ? `, +${addedFood} Food` : ""}`,
      );
      this.changed();
    };
  }

  /** Castle integrity, morale, kill statistics, boss rewards and director announcements. */
  private wireSurvival() {
    const e = this.enemies;
    e.onKill = () => {
      this.survival.stats.demons++;
      this.survival.rally();
    };
    e.onStrike = (_enemy, dealt, killed) => {
      // Hit-stop only for the knight's own blows, kept brief so combat never feels sluggish.
      if (this.knight.combat.action) this.hitStop = Math.max(this.hitStop, killed ? 0.07 : dealt >= 30 ? 0.05 : 0.03);
    };
    e.onCastleHit = (amount) => {
      const wasDefeated = this.survival.defeated;
      const lost = this.survival.hitCastle(amount);
      const band = Math.ceil((this.survival.castleHp / this.survival.castleMax) * 4);
      if (band < this.lastCastleBand && !lost) {
        this.queueNotice(band <= 1 ? "THE CASTLE IS CRITICAL" : "THE CASTLE IS UNDER SIEGE");
        this.audio.play("moraleBreak");
      }
      this.lastCastleBand = band;
      if (lost && !wasDefeated) this.beginDefeat();
    };
    e.onMorale = (event) => {
      this.survival.morale(event);
      if (event === "breach") this.queueNotice("DEFENSIVE BREACH");
      else if (event === "bossArrives") this.queueNotice("THE ABYSSAL OVERLORD HAS AWAKENED");
      else if (event === "commanderSlain") this.milestone("firstCommander");
      else if (event === "invasionWon") {
        this.queueNotice("THE KINGDOM HAS SURVIVED");
        if (!this.enemies.breachedTonight && this.buildings.operational("wall").length > 0) this.milestone("firstWall");
        this.checkMilestones();
      }
      this.emit();
    };
    e.onBossDefeated = () => {
      if (!this.survival.claimBossReward(this.enemies.day)) return;
      // Paid exactly once per night: the claimed night is saved, so reloading cannot repeat it.
      const coins = 350;
      this.resources.addCoins(coins);
      this.survival.stats.coins += coins;
      this.resources.deposit("wood", 40);
      this.resources.deposit("stone", 40);
      const core = this.knight.stats.grantCore();
      this.queueNotice(core ? `OVERLORD SLAIN +${coins} COINS & EMBER CORE` : `OVERLORD SLAIN +${coins} COINS`);
      this.milestone("firstBoss");
      this.changed();
    };
    e.onStage = (stage) => {
      const gates = this.enemies.rifts.activeGates();
      const sides = new Set(gates.map(g => g.side));
      const from = sides.size > 1 ? "BOTH FLANKS" : sides.has("east") ? "THE EAST" : "THE WEST";
      const type = this.enemies.status.siegeType;
      if (stage === "awakening") this.queueNotice(`RIFT AWAKENING${type ? ` - ${SIEGE_LABEL[type].toUpperCase()}` : ""}`);
      else if (stage === "assault") this.queueNotice(`DEMONS APPROACH FROM ${from}`);
      else this.queueNotice("SIEGE ESCALATION - HOLD THE WALLS");
    };
  }

  private milestone(id: MilestoneId) {
    const label = this.survival.unlock(id);
    if (label) {
      this.queueNotice(`MILESTONE: ${label.toUpperCase()}`);
      this.audio.play("dawnReward");
      this.changed();
    }
  }

  private checkMilestones() {
    if (this.enemies.raidsSurvived >= 1) this.milestone("firstNight");
    if (this.enemies.raidsSurvived >= 7) this.milestone("sevenNights");
    if (this.kingdom.level >= TIERS.length) this.milestone("castleMax");
  }

  /** Shows a banner now, or queues it behind the one currently on screen. */
  private queueNotice(text: string) {
    if (this.notice && this.noticeTimer > 0) {
      if (this.notices.length < 4 && !this.notices.includes(text) && this.notice !== text) this.notices.push(text);
      return;
    }
    this.showNotice(text);
  }

  /** The castle has fallen: a slow, shaking collapse, then the survival summary. */
  private beginDefeat() {
    this.defeatAge = 0;
    this.summaryReady = false;
    this.panel = null;
    this.camera.home();
    this.enemies.rifts.requestShake(1);
    this.audio.play("wallBreach");
    this.notices.length = 0;
    this.showNotice("THE CASTLE HAS FALLEN");
    this.noticeTimer = 6;
    this.emit();
  }

  private applySave(save: NonNullable<Awaited<ReturnType<typeof loadSave>>>) {
    const s = save.settings;
      this.kingdom.restore(save.kingdom);
      this.buildings.restore(save.buildings);
      this.syncCaps();
      this.resources.restore(save.resources, this.kingdom.level);
      this.villagers.restore(save.villagers);
      this.knight.stats.restore(save.player);
      this.enemies.restore(save.world, this.kingdom.level);
    // Version 1/2 saves carry no survival block: defaults apply and nothing is lost.
    this.survival.restore(save.survival, this.kingdom.level);
    this.enemies.setDifficulty(this.survival.difficulty);
    this.lastCastleBand = Math.ceil((this.survival.castleHp / this.survival.castleMax) * 4);
    if (typeof save.world?.hour === "number" && Number.isFinite(save.world.hour)) {
      this.cycle.hour = clamp(save.world.hour, 0, 23.99);
    }
    this.camera.setZoom(s.zoom);
    if (typeof s.volume === "number" && Number.isFinite(s.volume)) this.audio.setVolume(s.volume);
    if (typeof s.muted === "boolean") this.audio.setMuted(s.muted);
    if (typeof s.follow === "boolean") this.follow = s.follow;
    this.revision++;
  }

  private syncCaps() {
    this.resources.updateCaps(this.kingdom.level, this.buildings.storageLevelsTotal);
  }

  private showNotice(text: string) {
    this.notice = text;
    this.noticeTimer = 3.8;
    this.emit();
  }

  // ── commands from the interface ──
  togglePanel(panel: Panel, tab?: KingdomTab) {
    if (tab) this.tab = tab;
    this.panel = panel === this.panel && !tab ? null : panel;
    if (this.panel !== "site") this.selectedSiteId = null;
    this.emit();
  }
  setTab(tab: KingdomTab) {
    this.tab = tab;
    this.panel = "upgrade";
    this.selectedSiteId = null;
    this.emit();
  }
  inspectSite(siteId: string) {
    if (!this.buildings.siteById(siteId)) return;
    this.selectedSiteId = siteId;
    this.panel = "site";
    this.emit();
  }
  inspectNearestSite() {
    const near = this.buildings.nearestSite(this.knight.x, 260) ?? BUILD_SITES[4];
    this.inspectSite(near.id);
  }
  closePanel() {
    if (this.panel) {
      this.panel = null;
      this.selectedSiteId = null;
      this.emit();
    }
  }
  previewCastle(target: HTMLCanvasElement, level: number) {
    this.renderer.castlePreview(target, level);
  }
  upgrade() {
    if (!this.kingdom.upgrade(this.knight.x)) {
      const cost = this.kingdom.cost;
      if (cost !== null && this.kingdom.coins < cost) this.showNotice(`Need ${cost - this.kingdom.coins} more Coins`);
      return false;
    }
    this.syncCaps();
    this.survival.setLevel(this.kingdom.level);
    this.checkMilestones();
    this.panel = null;
    this.camera.home();
    this.audio.play("upgrade");
    this.changed();
    return true;
  }
  buildAt(siteId: string, kind: BuildingKind): boolean {
    const spec = BUILDINGS[kind].levels[0];
    if (!this.resources.canAfford(spec.cost)) {
      this.showNotice(this.resources.missing(spec.cost));
      return false;
    }
    if (!this.buildings.build(siteId, kind, (cost) => this.resources.spend(cost))) return false;
    this.syncCaps();
    this.revision++;
    this.survival.stats.buildings++;
    this.showNotice(`Constructing ${BUILDINGS[kind].label}`);
    this.changed();
    return true;
  }
  upgradeBuilding(siteId: string): boolean {
    const b = this.buildings.atSite(siteId);
    if (!b || b.progress < 1 || b.ruined) return false;
    const next = BUILDINGS[b.kind].levels[b.level];
    if (!next) return false;
    if (!this.resources.canAfford(next.cost)) {
      this.showNotice(this.resources.missing(next.cost));
      return false;
    }
    if (!this.buildings.upgrade(siteId, (cost) => this.resources.spend(cost))) return false;
    this.syncCaps();
    this.revision++;
    this.showNotice(`Upgrading to ${next.name}`);
    this.changed();
    return true;
  }
  repairBuilding(siteId: string): boolean {
    const b = this.buildings.atSite(siteId);
    if (!b) return false;
    const cost = this.buildings.repairCost(b);
    if (!this.resources.canAfford(cost)) {
      this.showNotice(this.resources.missing(cost));
      return false;
    }
    if (!this.buildings.repair(siteId, (c) => this.resources.spend(c))) return false;
    this.syncCaps();
    this.revision++;
    this.showNotice(`Repaired ${BUILDINGS[b.kind].label}`);
    this.changed();
    return true;
  }
  recruit(role: VillagerRole): boolean {
    const maxPop = this.villagers.maxPopulation(this.kingdom.level, this.buildings.farmLevelsTotal);
    if (this.villagers.count() >= maxPop) {
      this.showNotice("Population cap reached — build Farms or upgrade Castle");
      return false;
    }
    const cost = ROLES[role].cost;
    if (!this.resources.canAfford(cost)) {
      this.showNotice(this.resources.missing(cost));
      return false;
    }
    if (!this.villagers.recruit(role, maxPop, (c) => this.resources.spend(c), this.buildings)) return false;
    this.audio.play("coin");
    this.showNotice(`Recruited ${ROLES[role].label}`);
    this.changed();
    return true;
  }
  reassignWorker(role: Exclude<VillagerRole, "worker">): boolean {
    if (!this.villagers.reassignWorker(role, (c) => this.resources.spend(c), this.buildings)) {
      this.showNotice("Need an available Worker and materials");
      return false;
    }
    this.audio.play("build");
    this.showNotice(`Assigned Worker as ${ROLES[role].label}`);
    this.changed();
    return true;
  }
  upgradeGear(key: GearKey): boolean {
    const next = this.knight.stats.nextTier(key);
    if (!next) return false;
    if (this.buildings.workshopLevel < next.workshop) {
      this.showNotice(`Requires Workshop Lv. ${next.workshop}`);
      return false;
    }
    if (!this.resources.canAfford(next.cost)) {
      this.showNotice(this.resources.missing(next.cost));
      return false;
    }
    if (!this.knight.stats.upgrade(key, this.buildings.workshopLevel, (c) => this.resources.spend(c))) return false;
    this.audio.play("upgrade");
    this.showNotice(`Forged ${next.name}`);
    this.changed();
    return true;
  }
  runToGate() {
    this.closePanel();
    this.knight.moveTo(KNIGHT.spawnX, true);
    this.marker = { x: KNIGHT.spawnX, age: 0, kind: "run" };
    // Restore the castle framing, including the flag and its upgrade prompt.
    this.camera.home();
    if (this.follow) this.camera.follow(this.followPoint);
    this.changed();
  }
  guard(held: boolean) {
    if (held) this.closePanel();
    this.knight.guard(held);
  }
  strike(action: Strike) {
    this.closePanel();
    const ok = this.knight.strike(action);
    if (ok && action === "royal") this.enemies.rifts.requestShake(0.3);
    return ok;
  }
  dodge() {
    this.closePanel();
    return this.knight.dodge();
  }
  zoom(step: number) {
    this.input.zoomBy(step);
  }
  steer(direction: number) {
    if (direction) this.camera.release();
    this.input.buttonDirection = direction;
  }
  home() {
    this.closePanel();
    this.camera.home();
    this.changed();
  }
  returnToKnight() {
    if (this.follow) this.camera.follow(this.followPoint);
    else this.camera.glideTo(this.knight.x);
  }
  toggleFollow() {
    this.follow = !this.follow;
    if (this.follow) this.camera.follow(this.followPoint);
    else this.camera.release();
    this.changed();
  }
  togglePause() {
    this.cycle.paused = !this.cycle.paused;
    this.emit();
  }
  cycleSpeed() {
    const i = TIME.speeds.indexOf(this.cycle.speed as (typeof TIME.speeds)[number]);
    this.cycle.speed = TIME.speeds[(i + 1) % TIME.speeds.length];
    this.emit();
  }
  preview(stage: StageId) {
    this.cycle.glideTo(STAGES.find((s) => s.id === stage)!.preview);
  }
  setMuted(muted: boolean) {
    if (!muted && this.audio.volume === 0) this.audio.setVolume(INITIAL_STATE.volume);
    this.audio.setMuted(muted);
    this.changed();
  }
  setVolume(v: number) {
    this.audio.setVolume(v);
    if (v > 0 && this.audio.muted) this.audio.setMuted(false);
    this.changed();
  }

  // ── menu, settings, saving ──
  startGame() {
    this.menuOpen = false;
    this.audio.unlock();
    this.emit();
  }
  setDifficulty(d: Difficulty) {
    if (!(d in DIFFICULTY)) return;
    this.survival.difficulty = d;
    this.enemies.setDifficulty(d);
    this.changed();
    if (!this.menuOpen) this.showNotice(`${DIFFICULTY[d].label} difficulty - applies from the next night`);
  }
  setShake(on: boolean) {
    this.survival.shake = on;
    this.changed();
  }
  saveNow() {
    this.persist();
    this.showNotice("Game saved");
  }
  /** Reloads the page, which re-reads the latest valid save (nothing is written while defeated). */
  reloadLatest() {
    this.ready = false;
    try { sessionStorage.setItem("emberwatch:skipMenu", "1"); } catch { /* ignore */ }
    location.reload();
  }
  toMenu() {
    this.ready = false;
    location.reload();
  }
  /** Backs up the old profile (never deleting it), writes a fresh one, then restarts. */
  async newKingdom() {
    this.ready = false;
    const fresh = new Survival();
    fresh.difficulty = this.survival.difficulty;
    fresh.shake = this.survival.shake;
    fresh.setLevel(1);
    await backupSave();
    await resetSave(
      { zoom: this.camera.zoom, volume: this.audio.volume, muted: this.audio.muted, follow: this.follow },
      fresh.snapshot(),
    );
    try { sessionStorage.setItem("emberwatch:skipMenu", "1"); } catch { /* ignore */ }
    location.reload();
  }

  destroy() {
    this.disposed = true;
    cancelAnimationFrame(this.frame);
    window.removeEventListener("pointerdown", this.unlock, true);
    window.removeEventListener("pointerup", this.unlock, true);
    window.removeEventListener("keydown", this.unlock, true);
    this.observer.disconnect();
    this.input.destroy();
    this.audio.destroy();
  }

  /** Screen → world. Supports clicking enemies, buildings/plots, castle, practice objects, or walkable turf. */
  private tap(deviceX: number, deviceY: number, double: boolean) {
    const dismissed = !!this.panel;
    this.closePanel();
    const s = this.camera.scale;
    const w = Math.ceil(this.canvas.width / s);
    const ground = groundLine(Math.ceil(this.canvas.height / s));
    const row = deviceY / s;
    const x = this.scene.camX + deviceX / s - Math.round(w / 2);
    const above = ground - row;

    // 1. Clicking an enemy engages them directly
    const enemy = this.enemies.enemyAt(x, above);
    if (enemy) {
      const goal = this.knight.moveTo(enemy.x, true, null, enemy);
      this.marker = { x: goal, age: 0, kind: "run" };
      if (this.follow && Math.abs(this.knight.x - this.camera.x) < this.camera.worldWidth / 2) this.camera.follow(this.followPoint);
      return;
    }

    // 2. Clicking a settlement plot or building opens its compact site panel (only on single clean click)
    const hitSite = !dismissed && !double ? this.buildings.hitTest(x, above) : null;
    if (hitSite && above > 10) {
      this.inspectSite(hitSite.id);
      return;
    }

    // 3. Clicking the castle opens Castle upgrades
    const site = this.renderer.castleSize(this.kingdom.level);
    if (!dismissed && row < ground - TAP_REACH && row > ground - site.height &&
        Math.abs(x - WORLD.castleX) < (above > 75 ? site.width * 0.23 : site.width / 2)) {
      this.togglePanel("upgrade", "castle");
      return;
    }

    // 4. Water or sky
    if (row > ground + WORLD.bankDepth || row < ground - TAP_REACH) {
      if (row > ground) this.marker = { x, age: 0, kind: "blocked" };
      return;
    }

    // 5. Walk / run along the flat meadow (or click practice target)
    const goal = this.knight.moveTo(x, double, this.knight.combat.objectAt(x, above));
    this.marker = { x: goal, age: 0, kind: double ? "run" : "walk" };
    if (this.follow && Math.abs(this.knight.x - this.camera.x) < this.camera.worldWidth / 2) this.camera.follow(this.followPoint);
  }

  private emit() {
    this.syncCaps();
    const roles: Record<VillagerRole, number> = {
      worker: this.villagers.count("worker"),
      lumberjack: this.villagers.count("lumberjack"),
      farmer: this.villagers.count("farmer"),
      archer: this.villagers.count("archer"),
      guard: this.villagers.count("guard"),
    };
    this.shown = {
      canZoomIn: this.camera.canZoomIn,
      canZoomOut: this.camera.canZoomOut,
      hour: Math.floor(this.cycle.hour * 60) / 60,
      day: this.enemies.day,
      stage: this.cycle.stage,
      paused: this.cycle.paused,
      speed: this.cycle.speed,
      follow: this.follow,
      muted: this.audio.muted,
      volume: this.audio.volume,
      coins: this.kingdom.coins,
      wood: this.resources.wood,
      stone: this.resources.stone,
      food: this.resources.food,
      caps: { ...this.resources.capacity },
      pop: this.villagers.count(),
      maxPop: this.villagers.maxPopulation(this.kingdom.level, this.buildings.farmLevelsTotal),
      roles,
      hp: Math.round(this.knight.stats.hp),
      maxHp: this.knight.stats.maxHp,
      dead: this.knight.stats.dead,
      gear: {
        sword: this.knight.stats.sword,
        shield: this.knight.stats.shield,
        armor: this.knight.stats.armor,
        mastery: this.knight.stats.mastery,
      },
      workshopLevel: this.buildings.workshopLevel,
      raid: this.enemies.status,
      survival: {
        castleHp: Math.round(this.survival.castleHp),
        castleMax: this.survival.castleMax,
        civilian: Math.round(this.survival.civilian),
        soldier: Math.round(this.survival.soldier),
        difficulty: this.survival.difficulty,
        shake: this.survival.shake,
        defeated: this.survival.defeated,
        summaryReady: this.summaryReady,
        milestones: [...this.survival.milestones],
        cores: this.knight.stats.cores,
        stats: { ...this.survival.stats, nights: this.enemies.raidsSurvived, commanders: this.enemies.commanders },
      },
      menu: this.menuOpen,
      hasSave: this.hasSaved,
      level: this.kingdom.level,
      near: this.kingdom.near(this.knight.x),
      building: this.kingdom.building,
      action: this.knight.combat.action,
      cooldown: Math.ceil(this.knight.combat.cooldown * 5) / 5,
      maxCooldown: this.knight.stats.royalCooldown,
      stamina: Math.round(this.knight.combat.stamina),
      maxStamina: this.knight.combat.maxStamina,
      combo: this.knight.combat.comboStep,
      exhausted: this.knight.combat.exhausted,
      panel: this.panel,
      tab: this.tab,
      selectedSiteId: this.selectedSiteId,
      notice: this.notice,
      revision: this.revision,
    };
    this.onState(this.shown);
  }

  private changed() {
    this.emit();
    this.persist();
  }

  /** Saves only once the stored profile has been read, and never while the castle is destroyed. */
  private persist() {
    if (!this.ready || this.survival.defeated) return;
    void writeSave({
      version: 3,
      survival: this.survival.snapshot(),
      settings: { zoom: this.camera.zoom, volume: this.audio.volume, muted: this.audio.muted, follow: this.follow },
      kingdom: this.kingdom.snapshot(),
      resources: this.resources.snapshot(),
      buildings: this.buildings.snapshot(),
      villagers: this.villagers.snapshot(),
      player: this.knight.stats.snapshot(),
      world: this.enemies.snapshot(this.cycle.hour, this.kingdom.level),
      rifts: this.enemies.rifts.snapshot(),
    });
  }

  private resize() {
    const dpr = window.devicePixelRatio || 1;
    this.dpr = dpr;
    const w = Math.max(1, Math.round(this.canvas.clientWidth * dpr));
    const h = Math.max(1, Math.round(this.canvas.clientHeight * dpr));
    if (this.frame && this.canvas.width === w && this.canvas.height === h) return;
    this.canvas.width = w;
    this.canvas.height = h;
    this.camera.resize(w, h);
    this.emit();
    this.draw();
  }

  private loop = (now: number) => {
    const elapsed = (now - (this.last || now)) / 1000;
    const dt = elapsed > 1 ? 0 : Math.min(0.3, elapsed);
    this.last = now;
    this.scene.t += dt;

    // The title menu and the final summary freeze the kingdom; defeat plays out in slow motion.
    let scale = 1;
    if (this.hitStop > 0) {
      this.hitStop = Math.max(0, this.hitStop - dt);
      scale = 0.12;
    }
    if (this.survival.defeated) {
      this.defeatAge += dt;
      scale = 0.25;
      if (!this.summaryReady && this.defeatAge >= 2.6) {
        this.summaryReady = true;
        this.emit();
      }
    }
    const frozen = this.menuOpen || this.summaryReady;
    const sdt = frozen ? 0 : dt * scale;
    this.cycle.update(frozen ? 0 : (elapsed > 1 ? dt : elapsed) * scale);
    this.light.update(this.cycle);
    this.wildlife.update(frozen ? 0 : dt);

    if (this.noticeTimer > 0) {
      this.noticeTimer = Math.max(0, this.noticeTimer - dt);
      if (this.noticeTimer === 0) {
        this.notice = null;
        const next = this.notices.shift();
        if (next) this.showNotice(next);
        else this.emit();
      }
    }

    if (!frozen && this.ready) {
      this.autosave += dt;
      if (this.autosave >= 20) {
        this.autosave = 0;
        this.persist();
      }
    }

    // A slow display must not reduce walking speed or skip a short hit window.
    const steps = frozen ? 0 : Math.max(1, Math.ceil(sdt * 30));
    const step = steps ? sdt / steps : 0;
    let reward = 0;
    for (let i = 0; i < steps; i++) {
      const fromX = this.knight.x;
      const respawned = this.knight.stats.update(step, this.kingdom.near(this.knight.x), this.enemies.active);
      if (respawned) {
        this.knight.controller.x = KNIGHT.spawnX;
        this.knight.controller.target = null;
        this.camera.home();
        this.showNotice("Respawned at the Castle Gate");
        this.changed();
      }
      this.knight.update(step, this.enemies);
      reward += this.kingdom.update(step, fromX, this.knight.x);
      this.survival.update(step, this.enemies.active, this.resources.food);
      this.buildings.update(step);
      this.villagers.update(step, this.cycle.hour, this.enemies.active, this.buildings, this.resources, this.enemies.list);
      this.enemies.update(
        step, this.cycle.hour, this.kingdom.level,
        this.knight.x, this.knight.stats.dead,
        this.buildings, this.villagers,
      );
      this.defense.update(step, this.enemies);
      this.camera.update(step, this.input.direction);
    }
    if (reward) {
      this.survival.stats.coins += Math.max(0, Math.round(reward));
      this.audio.play("coin");
      this.changed();
    }
    if (this.marker && (this.marker.age += dt) >= MARKER_SECONDS) this.marker = null;

    const torch = clamp(1.25 - Math.abs(this.camera.x - WORLD.castleX) / 480, 0, 1);
    this.audio.update({
      dt, hour: this.cycle.hour, torchPresence: torch,
      wildlifeScale: this.wildlife.wildlifeScale(this.enemies.active),
    });

    const { shown, cycle, knight, kingdom } = this;
    const raid = this.enemies.status;
    const clockTick = shown.hour !== Math.floor(cycle.hour * 60) / 60 &&
      (!cycle.gliding || shown.stage !== cycle.stage || now >= this.clockRefresh);
    if (clockTick) this.clockRefresh = now + 70;
    if (
      clockTick ||
      shown.day !== this.enemies.day ||
      shown.action !== knight.combat.action ||
      shown.cooldown !== Math.ceil(knight.combat.cooldown * 5) / 5 ||
      shown.stamina !== Math.round(knight.combat.stamina) ||
      shown.combo !== knight.combat.comboStep ||
      shown.exhausted !== knight.combat.exhausted ||
      shown.building !== kingdom.building ||
      shown.near !== kingdom.near(knight.x) ||
      shown.hp !== Math.round(knight.stats.hp) ||
      shown.dead !== knight.stats.dead ||
      shown.pop !== this.villagers.count() ||
      shown.raid.phase !== raid.phase ||
      shown.raid.stage !== raid.stage ||
      shown.raid.remaining !== raid.remaining ||
      shown.raid.defeated !== raid.defeated ||
      shown.raid.riftsOpen !== raid.riftsOpen ||
      shown.raid.warnings.length !== raid.warnings.length ||
      shown.raid.siegeType !== raid.siegeType ||
      shown.raid.boss?.hp !== raid.boss?.hp ||
      shown.raid.boss?.phase !== raid.boss?.phase ||
      shown.survival.castleHp !== Math.round(this.survival.castleHp) ||
      Math.abs(shown.survival.civilian - this.survival.civilian) >= 3 ||
      Math.abs(shown.survival.soldier - this.survival.soldier) >= 3 ||
      shown.revision !== this.revision
    ) this.emit();
    this.draw();
    this.frame = requestAnimationFrame(this.loop);
  };

  /** Render at art resolution, then upscale with nearest-neighbour sampling. */
  private draw() {
    const s = this.camera.scale;
    const w = Math.ceil(this.canvas.width / s);
    const h = Math.ceil(this.canvas.height / s);
    if (this.view.width !== w || this.view.height !== h) {
      this.view.width = w;
      this.view.height = h;
    }
    const k = this.knight.x;
    // while tracking, snap camera and knight to the pixel grid together so he never jitters
    this.scene.camX = this.camera.following ? Math.round(k) - Math.round(k - this.camera.x) : Math.round(this.camera.x);
    this.scene.hour = this.cycle.hour;
    this.scene.marker = this.marker;
    this.scene.selectedSiteId = this.selectedSiteId;
    this.scene.birdScatter = this.wildlife.birdScatterBoost;
    this.scene.shake = this.survival.shake ? this.enemies.rifts.shake : 0;
    this.renderer.render(this.view, this.scene);
    context(this.canvas).drawImage(this.view, 0, 0, Math.round(w * s), Math.round(h * s));

    // Contextual world-anchored prompt: shows near the Castle or nearest interactive Plot/Building
    if (this.onPin) {
      const ground = groundLine(h);
      let pin: PinAnchor | null = null;
      const nearSite = this.buildings.nearestSite(this.knight.x, 58);
      if (nearSite && !this.panel) {
        const b = this.buildings.atSite(nearSite.id);
        const top = b ? (b.ruined ? 26 : BUILDINGS[b.kind].height + 4) : 28;
        const px = Math.round((Math.round(w / 2) + nearSite.x - this.scene.camX) * s / this.dpr);
        const py = Math.round((ground - top) * s / this.dpr);
        const label = !b ? "Build" : b.ruined ? "Rebuild" : b.hp < b.maxHp ? "Repair" : BUILDINGS[b.kind].label;
        pin = { x: px, y: py, label, kind: "site", siteId: nearSite.id, ready: !b || b.ruined || b.hp < b.maxHp };
      } else if (!this.panel && this.kingdom.cost !== null && !this.kingdom.building && (this.kingdom.near(this.knight.x) || this.kingdom.coins >= this.kingdom.cost)) {
        const px = Math.round((Math.round(w / 2) + WORLD.castleX - this.scene.camX) * s / this.dpr);
        const py = Math.round((ground - this.renderer.castleSize(this.kingdom.level).height) * s / this.dpr);
        pin = { x: px, y: py, label: "Upgrade", kind: "castle", ready: this.kingdom.coins >= this.kingdom.cost };
      }
      const key = pin ? `${pin.x}:${pin.y}:${pin.label}:${pin.ready}` : "none";
      if (key !== this.lastPinKey) {
        this.lastPinKey = key;
        this.onPin(pin);
      }
    }
  }
}
