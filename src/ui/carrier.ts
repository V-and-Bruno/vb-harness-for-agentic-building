// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 V and Bruno LLC

import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { ConfigError, ParseError, messageOf } from "../errors.ts";
import { basename, dirname, isDir, isFile, join, readJson, sharingSafe } from "../fsx.ts";
import { isObject } from "../parse.ts";
import { type Care, type Print, type Step, type Wish, describe, inProject, isSame, printOf } from "./changes.ts";
import { type FolderPlace, OpenFolders } from "./folders.ts";

// The only file that changes anything in a folder the user opened (I16). It takes a list the user approved and nothing else, and knows no
// model. Nothing is ever lost: what is replaced or binned is kept here first. After a crash each step is judged by what is really there.

export interface Changes {
  id: string; chat: string; at: string; care: Care; folders: string[];
  /** stopped: the harness ended halfway */
  state: "waiting" | "doing" | "undoing" | "done" | "stopped" | "undone" | "dropped" | "replaced";
  /** what was replaced or binned was deleted at the user's wish: no undo any more */
  forgotten: boolean;
  steps: Step[];
}

const ID = /^[0-9a-f]{16}$/;
const isThere = (real: string): boolean => fs.lstatSync(real, { throwIfNoEntry: false }) !== undefined;
/** The very name a file has, capitals too. */
const isNamed = (real: string): boolean => isThere(real) && fs.readdirSync(dirname(real)).some((n) => n.normalize() === basename(real).normalize());

export class Carrier {
  readonly #dir: string;
  readonly #place: FolderPlace;
  #turn: Promise<unknown>;
  /** for tests: called before each thing that is done on the disk */
  readonly #before: (what: string) => void;

  constructor(home: string, place: FolderPlace, before: (what: string) => void = () => undefined) {
    [this.#dir, this.#place, this.#before] = [join(home, "agent", "changes"), place, before];
    this.#turn = this.#recover().catch(() => undefined);
  }

  /** Keep a list for the user to decide on. */
  create(chat: string, folders: readonly string[], care: Care, wishes: readonly Wish[]): Changes {
    const all: Changes = { id: randomBytes(8).toString("hex"), chat, at: new Date().toISOString(), care, folders: [...folders], state: "waiting", forgotten: false, steps: wishes.map((w) => w.step) };
    for (const id of this.#ids()) {
      const old = this.#ofChat(id, chat);
      if (old?.state === "waiting") this.#saved(old, { state: "replaced" });
    }
    fs.mkdirSync(join(this.#at(all.id), "new"), { recursive: true });
    fs.mkdirSync(join(this.#at(all.id), "old"), { recursive: true });
    for (const w of wishes) if (w.text !== null) fs.writeFileSync(this.#new(all, w.step), w.text);
    this.#save(all);
    return all;
  }

  /** @throws ParseError when there is no such list */
  get(id: string): Changes {
    const file = join(this.#at(id), "list.json");
    const raw = isFile(file) ? readJson(file) : null;
    if (!isObject(raw) || !Array.isArray(raw["steps"])) throw new ParseError("this list of changes is not there any more");
    return raw as unknown as Changes;
  }

  /** The text of one step, before and after, for the user to read. */
  texts(id: string, n: number): { before: string | null; after: string | null } {
    const all = this.get(id);
    const step = all.steps.find((s) => s.n === n);
    if (step === undefined) throw new ParseError("there is no such step");
    const read = (file: string): string | null => (isFile(file) ? fs.readFileSync(file, "utf8").slice(0, 400_000) : null);
    return { before: step.kind !== "change" ? null : step.state === "done" ? read(this.#old(all, step)) : read(step.fromReal!), after: step.next === null ? null : read(this.#new(all, step)) };
  }

  /** One line for the model: what became of a list. */
  tell(id: string): string {
    const { state, steps } = this.get(id);
    const count = (s: Step["state"]): number => steps.filter((x) => x.state === s).length;
    const not = steps.filter((s) => s.state === "failed").slice(0, 10).map((s) => `${s.from ?? s.to} (${s.why})`);
    const words = { waiting: "the user has not decided yet", dropped: "the user said no: nothing was changed", replaced: "a newer list took its place: nothing was changed", undone: "it was done, and then undone", doing: "it is being done", undoing: "it is being undone", stopped: `it stopped halfway: ${count("done")} are done`, done: `${count("done")} done, ${count("left")} left out by the user${not.length === 0 ? "" : `, ${count("failed")} not done: ${not.join("; ")}`}` };
    return `Your list of changes (${describe(steps)}): ${words[state]}.`;
  }

  /** @returns whether files of this chat are only here now, so that it may not simply be deleted */
  keeps(chat: string): boolean {
    return this.#ids().some((id) => {
      const all = this.#ofChat(id, chat);
      return all !== null && !all.forgotten && all.steps.some((s) => ["done", "doing"].includes(s.state) && s.kind === "bin");
    });
  }

  #ofChat(id: string, chat: string): Changes | null {
    try {
      const all = this.get(id);
      return all.chat === chat ? all : null;
    } catch {
      return null; // damaged
    }
  }

  /** The user said no. */
  drop(id: string): Promise<Changes> { return this.#next(() => this.#saved(this.#in(id, ["waiting"]), { state: "dropped" })); }

  /** The user said yes to these steps, or to finish what stopped halfway. */
  carryOut(id: string, wanted: readonly number[]): Promise<Changes> {
    return this.#next(async () => {
      const all = this.#in(id, ["waiting", "stopped"]);
      if (all.state === "waiting") {
        if (!all.steps.some((s) => wanted.includes(s.n))) throw new ParseError("choose at least one change");
        for (const s of all.steps) if (!wanted.includes(s.n)) s.state = "left";
      }
      this.#saved(all, { state: "doing" });
      let isFull = false;
      for (const step of all.steps.filter((s) => s.state === "todo")) {
        try {
          if (isFull) throw new ParseError("the disk is full");
          await this.#do(all, step);
          [step.state, step.why] = ["done", null];
        } catch (error) {
          isFull ||= (error as { code?: string }).code === "ENOSPC";
          await this.#backOut(all, step);
          // What failed may still have happened: the disk says, not the error.
          [step.state, step.why] = (await this.#isDone(all, step)) ? ["done", null] : ["failed", reason(error)];
          if (step.state === "failed") this.#clear(step);
        }
        // Kept with the start of the next step: after a crash the disk says whether this one was done.
      }
      return this.#saved(all, { state: "done" });
    });
  }

  /** Put everything back that was not changed since, the last step first. */
  undo(id: string): Promise<Changes> {
    return this.#next(async () => {
      const all = this.#in(id, ["done", "stopped"]);
      if (all.forgotten) throw new ConfigError("what was kept for undo was deleted");
      this.#saved(all, { state: "undoing" });
      for (const step of all.steps.filter((s) => s.state === "done").reverse()) {
        try {
          await this.#undo(all, step);
          [step.state, step.why] = ["undone", null];
        } catch (error) {
          this.#sweep(all, step);
          step.why = `not put back: ${reason(error)}`;
        }
      }
      return this.#saved(all, { state: all.steps.some((s) => s.state === "done") ? "done" : "undone" });
    });
  }

  /** Delete for good what was kept for undo, at the user's wish. */
  forget(id: string): Promise<Changes> {
    return this.#next(() => {
      const all = this.#in(id, ["done"]);
      fs.rmSync(join(this.#at(id), "old"), { recursive: true, force: true });
      return this.#saved(all, { forgotten: true });
    });
  }

  // --- one step ---

  async #do(all: Changes, step: Step): Promise<void> {
    const folders = new OpenFolders(all.folders, this.#place);
    if (step.from !== null) await this.#mustBe(folders, step.from, step.fromReal!, step.print!);
    if (step.to !== null) {
      const at = folders.spot(step.to);
      if (at.real !== step.toReal) throw new ParseError("its folder is another one now");
      if (at.taken !== null && at.taken !== step.fromReal) throw new ParseError("the name was taken meanwhile");
    }
    if ([step.fromReal, step.toReal].some((r) => r !== null && inProject(r))) throw new ParseError("it is in a code project now");
    if (step.toReal !== null) {
      for (let dir = dirname(step.toReal); !isDir(dir); dir = dirname(dir)) step.dirs.push(dir);
    }
    step.state = "doing";
    this.#save(all);
    if (step.toReal !== null) fs.mkdirSync(dirname(step.toReal), { recursive: true });
    if (step.kind === "make") await this.#put(all, step, this.#new(all, step), step.toReal!);
    else if (step.kind === "move") await this.#carry(all, step, step.fromReal!, step.toReal!);
    else if (step.kind === "bin") fs.rmSync(this.#old(all, step), { force: true }); // of a try that stopped halfway: the file itself is still in its place
    if (step.kind === "bin") await this.#carry(all, step, step.fromReal!, this.#old(all, step));
    if (step.kind === "change") {
      await this.#copy(step.fromReal!, this.#old(all, step));
      if (!isSame(await printOf(this.#old(all, step)), step.print!)) throw new ParseError("it was changed meanwhile");
      await this.#put(all, step, this.#new(all, step), step.fromReal!);
    }
    if (!(await this.#isDone(all, step))) throw new ParseError("the result is not what it should be");
  }

  async #undo(all: Changes, step: Step): Promise<void> {
    const folders = new OpenFolders(all.folders, this.#place);
    if (step.kind !== "bin") {
      const [path, real] = step.kind === "change" ? [step.from!, step.fromReal!] : [step.to!, step.toReal!];
      if (!isThere(real)) throw new ParseError("it is not there any more");
      await this.#mustBe(folders, path, real, step.kind === "move" ? step.print! : await printOf(this.#new(all, step)));
    }
    if (step.kind === "make") {
      this.#act(`remove ${step.toReal}`, () => fs.unlinkSync(step.toReal!)); // its text is still in "new"
      return this.#clear(step);
    }
    if (step.kind === "change") {
      if (!isSame(await printOf(this.#old(all, step)), step.print!)) throw new ParseError("what was kept is damaged");
      return this.#put(all, step, this.#old(all, step), step.fromReal!);
    }
    const back = folders.spot(step.from!);
    if (back.real !== step.fromReal || (back.taken !== null && back.taken !== step.toReal)) throw new ParseError("there is another file with its old name");
    fs.mkdirSync(dirname(step.fromReal!), { recursive: true });
    await this.#carry(all, step, step.kind === "bin" ? this.#old(all, step) : step.toReal!, step.fromReal!);
    this.#clear(step);
  }

  /** The file is still the one the user saw on the list. */
  async #mustBe(folders: OpenFolders, path: string, real: string, print: Print): Promise<void> {
    const at = folders.look(path);
    if (at.isFolder || at.real !== real) throw new ParseError("another file has its name now");
    if (!isSame(await printOf(real), print)) throw new ParseError("it was changed since");
  }

  /** Judged by the disk alone. */
  async #isDone(all: Changes, step: Step): Promise<boolean> {
    const is = async (real: string, print: Print): Promise<boolean> => isFile(real) && isSame(await printOf(real), print);
    if (step.kind === "make" || step.kind === "change") {
      const real = step.kind === "make" ? step.toReal! : step.fromReal!;
      return isFile(real) && (await printOf(real)).hash === step.next;
    }
    const to = step.kind === "move" ? step.toReal! : this.#old(all, step);
    return (await is(to, step.print!)) && isNamed(to) && !isNamed(step.fromReal!);
  }

  // A file goes to its new place in one move. On another disk a full copy is made and compared before the first one goes.
  async #carry(all: Changes, step: Step, from: string, to: string): Promise<void> {
    if (isThere(to) && !(isNamed(from) && fs.realpathSync.native(from) === fs.realpathSync.native(to))) throw new ParseError("the name was taken meanwhile");
    try {
      this.#act(`move ${to}`, () => sharingSafe(() => fs.renameSync(from, to)));
    } catch (error) {
      if ((error as { code?: string }).code !== "EXDEV") throw error;
      await this.#put(all, step, from, to);
      if (!isSame(await printOf(to), await printOf(from))) throw new ParseError("the copy is not the same");
      this.#act(`remove ${from}`, () => fs.unlinkSync(from));
    }
  }

  // The whole text is on the disk under another name before it takes its place, so there is never half a file.
  async #put(all: Changes, step: Step, from: string, to: string): Promise<void> {
    const half = this.#half(all, step, to);
    fs.rmSync(half, { force: true });
    await this.#copy(from, half);
    const was = fs.statSync(to, { throwIfNoEntry: false });
    if (was !== undefined) fs.chmodSync(half, was.mode);
    if (step.kind !== "change" && isThere(to)) throw new ParseError("the name was taken meanwhile");
    this.#act(`place ${to}`, () => sharingSafe(() => fs.renameSync(half, to)));
  }

  async #copy(from: string, to: string): Promise<void> {
    this.#before(`copy ${to}`);
    await fs.promises.copyFile(from, to);
    const { atime, mtime } = fs.statSync(from);
    const file = await fs.promises.open(to, "r+");
    try {
      await file.utimes(atime, mtime);
      await file.sync();
    } finally {
      await file.close();
    }
  }

  #act(what: string, action: () => void): void {
    this.#before(what);
    action();
  }

  #half(all: Changes, step: Step, to: string): string { return join(dirname(to), `.vbh-${all.id}-${step.n}.half`); }
  #new(all: Changes, step: Step): string { return join(this.#at(all.id), "new", String(step.n)); }
  #old(all: Changes, step: Step): string { return join(this.#at(all.id), "old", String(step.n)); }

  /** After a try that went wrong: no half file, and no second copy on another disk while the first one is still there. */
  async #backOut(all: Changes, step: Step): Promise<void> {
    this.#sweep(all, step);
    if (step.kind !== "move" || step.state !== "doing") return;
    const [from, to] = [step.fromReal!, step.toReal!];
    if (!isNamed(from) || !isNamed(to) || fs.statSync(from, { bigint: true }).ino === fs.statSync(to, { bigint: true }).ino) return;
    if (isSame(await printOf(from), step.print!) && isSame(await printOf(to), step.print!)) fs.unlinkSync(to);
  }

  /** Whether an undo that stopped halfway had put this one back already. */
  async #isBack(all: Changes, step: Step): Promise<boolean> {
    if (step.kind === "make") return !isThere(step.toReal!);
    if (!isNamed(step.fromReal!) || !isSame(await printOf(step.fromReal!), step.print!)) return false;
    // From another disk the first copy may still be there, while the file is back already.
    if (step.kind === "bin") fs.rmSync(this.#old(all, step), { force: true });
    if (step.kind !== "move" || !isNamed(step.toReal!)) return true;
    if (fs.statSync(step.fromReal!, { bigint: true }).ino === fs.statSync(step.toReal!, { bigint: true }).ino || !isSame(await printOf(step.toReal!), step.print!)) return false;
    fs.unlinkSync(step.toReal!);
    return true;
  }

  /** Take away a half written copy. */
  #sweep(all: Changes, step: Step): void {
    for (const real of [step.fromReal, step.toReal]) if (real !== null) fs.rmSync(this.#half(all, step, real), { force: true });
  }

  /** Take away the folders that were made for a step, while they are empty. */
  #clear(step: Step): void {
    for (const dir of step.dirs.splice(0)) {
      try {
        fs.rmdirSync(dir);
      } catch {
        return; // not empty, or gone
      }
    }
  }

  // --- the lists ---

  #at(id: string): string {
    if (!ID.test(id)) throw new ParseError("this list of changes is not there any more");
    return join(this.#dir, id);
  }

  #ids(): string[] { return isDir(this.#dir) ? fs.readdirSync(this.#dir).filter((id) => ID.test(id)) : []; }

  #in(id: string, states: readonly Changes["state"][]): Changes {
    const all = this.get(id);
    if (!states.includes(all.state)) throw new ConfigError("this was decided already");
    return all;
  }

  #saved(all: Changes, now: Partial<Changes>): Changes {
    this.#save(Object.assign(all, now));
    return all;
  }

  #save(all: Changes): void {
    // On the disk for sure before it takes the place of the last one.
    const [file, next] = [join(this.#at(all.id), "list.json"), join(this.#at(all.id), "list.next")];
    const opened = fs.openSync(next, "w");
    try {
      fs.writeSync(opened, `${JSON.stringify(all)}\n`);
      fs.fsyncSync(opened);
    } finally {
      fs.closeSync(opened);
    }
    sharingSafe(() => fs.renameSync(next, file));
  }

  // One list at a time, so that two never reach for the same file.
  #next<T>(work: () => Promise<T> | T): Promise<T> {
    const next = this.#turn.then(work);
    this.#turn = next.catch(() => undefined);
    return next;
  }

  async #recover(): Promise<void> {
    for (const id of this.#ids()) {
      try {
        const all = this.get(id);
        if (all.state !== "doing" && all.state !== "undoing") continue;
        for (const step of all.steps) {
          if (all.state === "undoing") {
            this.#sweep(all, step);
            if (step.state === "done" && (await this.#isBack(all, step))) {
              step.state = "undone";
              this.#clear(step);
            }
          } else if (step.state === "doing") {
            await this.#backOut(all, step);
            step.state = (await this.#isDone(all, step)) ? "done" : "todo";
            if (step.state === "todo") this.#clear(step);
          }
        }
        this.#saved(all, { state: "stopped" });
      } catch {
        // damaged: it stays as it is, with everything that was kept
      }
    }
  }
}

function reason(error: unknown): string {
  if (error instanceof ParseError) return error.message;
  const { code } = error as { code?: string };
  const words: Record<string, string> = { ENOSPC: "the disk is full", EBUSY: "another program has it open", EPERM: "it is locked, or another program has it open", EACCES: "you may not change it", ENOENT: "it is not there any more", ENAMETOOLONG: "the name is too long" };
  return words[code ?? ""] ?? messageOf(error);
}
