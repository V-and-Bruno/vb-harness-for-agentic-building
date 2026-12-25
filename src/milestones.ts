// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// Copyright 2026 V and Bruno LLC

// The milestones: enough of them, and far enough apart, for years of work. The kinds come in the order a new user meets
// them. Each counts something real that the harness knows anyway, none is random, and none is lost by being away. The id
// names the badge ("parts-10" has the badge of "parts").

export interface Milestone { id: string; group: string; name: string; text: string; now: number; goal: number }

/** What the milestones count. */
export interface Counts {
  chats: number;
  /** messages the user sent */
  messages: number;
  /** the most answers in one chat */
  longestChat: number;
  projects: number;
  /** pieces of work that passed their checks */
  parts: number;
  /** of those, right at the first try */
  firstTries: number;
  /** the most pieces in a row that passed at the first try */
  bestRow: number;
  /** builds with every piece passed */
  builds: number;
  /** whole builds where every piece passed at the first try */
  clean: number;
  /** the most pieces in one whole build */
  biggest: number;
  /** wrong answers the checks refused */
  caught: number;
  goalDays: number;
  /** the longest streak, in days */
  streak: number;
  /** days with a checked piece, in a row or not */
  days: number;
  /** calendar months with a checked piece */
  months: number;
  /** the most pieces on one day, and in one week */
  bestDay: number;
  bestWeek: number;
  /** days with three pieces or more, all right at the first try */
  perfectDays: number;
  /** pieces on each day of the week, from Sunday */
  weekdays: readonly number[];
  /** times the user came back after a week or more */
  returns: number;
  tasks: number;
  models: number;
  helpers: number;
  level: number;
  points: number;
}

type Step = readonly [goal: number, name: string];
interface Kind { id: string; group: string; now: (c: Counts) => number; text: (goal: string, one: boolean) => string; steps: readonly Step[] }

const KINDS: readonly Kind[] = [
  { id: "chats", group: "Chats", now: (c) => c.chats, text: (g, one) => (one ? "Have your first real chat" : `Have ${g} real chats`),
    steps: [[1, "First words"], [5, "Small talk"], [10, "Regular"], [25, "Good company"], [50, "Deep bench"], [100, "Open book"], [250, "Always talking"], [500, "Five hundred chats"], [1000, "A thousand and one ideas"], [2500, "Library"]] },
  { id: "projects", group: "Projects", now: (c) => c.projects, text: (g, one) => (one ? "Add your first project" : `Have ${g} projects`),
    steps: [[1, "New ground"], [2, "Side project"], [3, "Juggler"], [5, "Studio"], [10, "Agency"], [15, "Workshop"], [25, "Portfolio"], [50, "Holding company"], [100, "Conglomerate"]] },
  { id: "parts", group: "Pieces of work", now: (c) => c.parts, text: (g, one) => (one ? "Your first piece passed its checks" : `${g} pieces passed their checks`),
    steps: [[1, "It works"], [5, "Handful"], [10, "Warmed up"], [25, "Finding a rhythm"], [50, "Fifty up"], [100, "Hundred up"], [250, "Heavy lifter"], [500, "Machine"], [750, "Full load"], [1000, "Four digits"], [1500, "Long haul"], [2500, "Unstoppable"], [5000, "Living legend"], [7500, "Mountain mover"], [10_000, "Ten thousand"], [25_000, "Whole city"], [50_000, "Whole country"], [100_000, "Whole world"]] },
  { id: "goal", group: "Daily goals", now: (c) => c.goalDays, text: (g, one) => (one ? "Reach your daily goal" : `Reach your daily goal on ${g} days`),
    steps: [[1, "Goal!"], [3, "Three for three"], [5, "Five goals"], [10, "Ten goals"], [25, "Goal getter"], [50, "Always hits"], [100, "Hundred goals"], [150, "Season ticket"], [250, "Top scorer"], [365, "A year of goals"], [500, "Hall of fame"], [1000, "Thousand goals"]] },
  { id: "builds", group: "Whole builds", now: (c) => c.builds, text: (g, one) => (one ? "A build with every piece passed" : `${g} builds with every piece passed`),
    steps: [[1, "Whole thing"], [3, "Hat-trick"], [5, "Five alive"], [10, "Ten for ten"], [25, "Reliable"], [50, "Shipyard"], [100, "Hundred builds"], [250, "Fleet"], [500, "Armada"], [1000, "Thousand ships"], [2500, "Empire"], [5000, "Builder of builders"], [10_000, "Ten thousand builds"]] },
  { id: "tasks", group: "Taskmaster", now: (c) => c.tasks, text: (g, one) => (one ? "Tick off your first Taskmaster task" : `Tick off ${g} Taskmaster tasks`),
    steps: [[1, "Crossed off"], [5, "On it"], [10, "Getting it done"], [25, "Tidy mind"], [50, "Clear desk"], [75, "Inbox hero"], [100, "List crusher"], [250, "Nothing left"], [500, "Taskmaster"], [1000, "Grand taskmaster"], [2500, "Everything, always"]] },
  { id: "first", group: "First tries", now: (c) => c.firstTries, text: (g, one) => (one ? "A piece right at the first try" : `${g} pieces right at the first try`),
    steps: [[1, "Nailed it"], [10, "Good aim"], [25, "Steady hand"], [50, "Marksman"], [100, "Sharpshooter"], [250, "Natural"], [500, "Master's touch"], [1000, "Right first time"], [2500, "Golden hands"], [5000, "Sixth sense"], [10_000, "It just works"], [25_000, "Like magic"]] },
  { id: "row", group: "First tries in a row", now: (c) => c.bestRow, text: (g) => `${g} pieces in a row passed at the first try`,
    steps: [[3, "Triple"], [5, "On a roll"], [10, "Clean ten"], [15, "Hot hand"], [25, "Untouchable"], [50, "Perfectionist"], [75, "Ice cold"], [100, "Never misses"], [250, "Out of this world"], [500, "Perfect storm"]] },
  { id: "clean", group: "Flawless builds", now: (c) => c.clean, text: (g, one) => (one ? "A whole build right at the first try" : `${g} whole builds right at the first try`),
    steps: [[1, "Flawless"], [3, "No notes"], [5, "Smooth"], [10, "Spotless"], [25, "Crystal clear"], [50, "Second nature"], [100, "Work of art"], [250, "Gallery"], [500, "Museum"], [1000, "Masterpiece"]] },
  { id: "caught", group: "Mistakes caught", now: (c) => c.caught, text: (g, one) => (one ? "A wrong answer caught before you saw it" : `${g} wrong answers caught before you saw them`),
    steps: [[1, "Not today"], [10, "Good eye"], [25, "Second look"], [50, "Sharp eye"], [100, "Eagle eye"], [250, "Lookout"], [500, "Watchtower"], [1000, "Iron gate"], [2500, "Fortress"], [5000, "Nothing gets past"], [10_000, "Great wall"]] },
  { id: "streak", group: "Streaks", now: (c) => c.streak, text: (g) => `Checked work on ${g} days in a row`,
    steps: [[2, "Back again"], [3, "Three days"], [5, "Working week"], [7, "Full week"], [14, "Two weeks"], [21, "Making it a habit"], [30, "Full month"], [50, "Fifty in a row"], [60, "Two months"], [100, "Hundred days"], [150, "Going strong"], [200, "Two hundred days"], [300, "Almost a year"], [365, "Full year"], [500, "Five hundred days"], [730, "Two full years"], [1000, "Thousand days"], [1500, "Fifteen hundred days"]] },
  { id: "days", group: "Days worked", now: (c) => c.days, text: (g) => `Checked work on ${g} days in total`,
    steps: [[3, "Third visit"], [5, "Settling in"], [10, "Ten good days"], [15, "Part of the week"], [25, "Feels like home"], [50, "Fifty days"], [100, "Old friend"], [200, "Fixture"], [250, "Veteran"], [365, "A year of work"], [500, "Part of the furniture"], [750, "Institution"], [1000, "Four-digit days"], [1500, "Lifer"], [2000, "Part of history"]] },
  { id: "months", group: "Months with us", now: (c) => c.months, text: (g) => `Checked work in ${g} different months`,
    steps: [[2, "Second month"], [3, "One quarter"], [6, "Half a year"], [9, "Three quarters"], [12, "Twelve months"], [18, "Year and a half"], [24, "Two years in"], [36, "Three years in"], [48, "Four years in"], [60, "Five years in"], [120, "A whole decade"]] },
  { id: "day", group: "Best day", now: (c) => c.bestDay, text: (g) => `${g} pieces passed on one day`,
    steps: [[3, "Solid day"], [5, "Good day"], [10, "Great day"], [15, "Flying"], [20, "Full steam"], [30, "Day to remember"], [50, "Marathon"], [75, "Ultramarathon"], [100, "Hundred in a day"], [150, "Off the charts"]] },
  { id: "week", group: "Best week", now: (c) => c.bestWeek, text: (g) => `${g} pieces passed in one week, Monday to Sunday`,
    steps: [[5, "Good week"], [10, "Strong week"], [25, "Great week"], [50, "Huge week"], [75, "Week of wonders"], [100, "Hundred-piece week"], [150, "Sprint of the year"], [250, "Unreal week"], [500, "Week of legends"]] },
  { id: "perfect", group: "Perfect days", now: (c) => c.perfectDays, text: (g, one) => (one ? "A day with 3 pieces or more, all right at the first try" : `${g} days with 3 pieces or more, all right at the first try`),
    steps: [[1, "Perfect day"], [3, "Three perfect days"], [5, "Charmed"], [10, "Ten perfect days"], [25, "Blue skies"], [50, "Endless summer"], [100, "Hundred perfect days"]] },
  { id: "size", group: "Big builds", now: (c) => c.biggest, text: (g) => `Finish a build with ${g} pieces`,
    steps: [[3, "Small house"], [5, "Bigger idea"], [8, "Two floors"], [10, "Big build"], [15, "Tower"], [20, "Skyline"]] },
  ...weekdays(),
  { id: "back", group: "Welcome back", now: (c) => c.returns, text: (g, one) => (one ? "Build again after a week or more away" : `Build again after a week or more away, ${g} times`),
    steps: [[1, "Welcome back"], [3, "Good to see you"], [5, "Like you never left"], [10, "Always a place for you"]] },
  { id: "messages", group: "Messages", now: (c) => c.messages, text: (g) => `Send ${g} messages`,
    steps: [[10, "Hello there"], [50, "Getting to know you"], [100, "Hundred messages"], [250, "Pen pal"], [500, "Storyteller"], [1000, "Thousand messages"], [2500, "Novelist"], [5000, "Trilogy"], [10_000, "Complete works"], [25_000, "Whole shelf"], [50_000, "Own language"]] },
  { id: "talk", group: "Long chats", now: (c) => c.longestChat, text: (g) => `Get ${g} answers in one chat`,
    steps: [[5, "Follow-up question"], [10, "Good conversation"], [25, "Deep dive"], [50, "Rabbit hole"], [100, "All night long"], [200, "One very long story"]] },
  { id: "models", group: "Models tried", now: (c) => c.models, text: (g) => `Chat with ${g} different models`,
    steps: [[2, "Polyglot"], [3, "Third opinion"], [4, "Explorer"], [6, "Collector"], [8, "Connoisseur"], [10, "Well travelled"], [15, "World tour"], [20, "Curator"], [30, "Met them all"]] },
  { id: "helpers", group: "Models working together", now: (c) => c.helpers, text: (g, one) => (one ? "Let a model ask another model for help" : `${g} answers across multiple models`),
    steps: [[1, "Second opinion"], [5, "Team player"], [10, "Teamwork"], [25, "Full table"], [50, "Orchestrator"], [100, "Full orchestra"], [250, "Conductor"], [500, "Grand finale"], [1000, "Standing ovation"], [2500, "Encore"]] },
  { id: "level", group: "Levels", now: (c) => c.level, text: (g) => `Reach level ${g}`,
    steps: [[2, "Level up"], [3, "Lift-off"], [5, "Climbing"], [10, "Double digits"], [15, "Fifteen floors up"], [20, "High ground"], [25, "Above the clouds"], [30, "Thin air"], [40, "Base camp"], [50, "Summit"], [75, "Stratosphere"], [100, "Orbit"], [150, "Moon"], [200, "Deep space"], [300, "Another galaxy"]] },
  { id: "points", group: "Points", now: (c) => c.points, text: (g) => `Earn ${g} points`,
    steps: [[500, "First five hundred"], [1000, "One thousand"], [5000, "Five thousand"], [10_000, "Five digits"], [25_000, "Quarter way"], [50_000, "Halfway to six digits"], [100_000, "Six digits"], [250_000, "Quarter million"], [500_000, "Half a million"], [1_000_000, "One million"], [2_500_000, "Multi-millionaire"], [5_000_000, "Five million"], [10_000_000, "Ten million"], [25_000_000, "Beyond counting"]] },
];

function weekdays(): Kind[] {
  const names = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  const each = [1, 2, 3, 4, 5, 6, 0].map((day): Kind => {
    const name = names[day] ?? "";
    return { id: `on${name.toLowerCase()}`, group: `${name}s`, now: (c) => c.weekdays[day] ?? 0, text: (g, one) => (one ? `A piece passed on a ${name}` : `${g} pieces passed on ${name}s`),
      steps: [[1, `First ${name}`], [25, `${name} regular`], [100, `${name} pro`], [500, `${name} legend`]] };
  });
  return [{ id: "allweek", group: "Every day of the week", now: (c) => Math.min(...c.weekdays), text: (g, one) => (one ? "A piece on every day of the week, whichever weeks" : `${g} pieces on every day of the week`),
    steps: [[1, "All seven"], [10, "Any day works"], [50, "Every day counts"], [100, "Seven hundred strong"]] }, ...each];
}

/** The reached ones are counted too, so there is always one more thing to reach. */
const COLLECTED: readonly Step[] = [[5, "Getting started"], [10, "First ten"], [25, "Shelf full"], [50, "Trophy case"], [75, "Second case"], [100, "Trophy room"], [150, "Trophy hall"], [200, "Trophy house"], [250, "Trophy palace"], [290, "Nearly everything"]];

export function milestones(counts: Counts): Milestone[] {
  const all = KINDS.flatMap((k) => steps(k.id, k.group, k.steps, k.now(counts), k.text));
  const reached = all.filter((m) => m.now >= m.goal).length;
  return [...steps("all", "Milestones", COLLECTED, reached, (g) => `Reach ${g} milestones`), ...all];
}

function steps(id: string, group: string, list: readonly Step[], now: number, text: Kind["text"]): Milestone[] {
  return list.map(([goal, name]) => ({ id: `${id}-${goal}`, group, name, text: text(goal.toLocaleString("en-US"), goal === 1), now: Math.min(now, goal), goal }));
}
